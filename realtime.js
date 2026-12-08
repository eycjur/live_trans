/* 音声はブラウザから各社の API へ直接送信する。翻訳音声は再生しない。 */
class RealtimeTranslation {
    constructor({ provider, apiKey, language, source, onText, onReady, onEnded, onError, onWarning }) {
        Object.assign(this, { provider, apiKey, language, source, onText, onReady, onEnded, onError, onWarning });
        this.abort = new AbortController();
        this.sourceText = '';
        this.targetText = '';
        this.closed = false;
        this.stopping = false;
        this.ready = false;
    }

    async start() {
        try {
            if (!window.isSecureContext || !navigator.mediaDevices) {
                throw new Error('HTTPS または localhost で開いてください。');
            }
            if (this.source === 'tab' && !navigator.mediaDevices.getDisplayMedia) {
                throw new Error('このブラウザはタブ音声の共有に対応していません。デスクトップ版 Chrome を使用してください。');
            }
            // 共有ダイアログはユーザー操作から直接開く。
            const stream = await (this.source === 'tab'
                ? navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
                : navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }));
            if (this.closed) { stream.getTracks().forEach(t => t.stop()); return; }
            this.stream = stream;
            if (!stream.getAudioTracks().length) {
                throw new Error('音声が共有されていません。タブを選び「タブの音声も共有」を有効にしてください。');
            }
            for (const track of stream.getTracks()) {
                track.addEventListener('ended', () => { if (!this.closed && !this.stopping) this.onEnded(); });
            }
            this.setupTimer = setTimeout(() => this.fail(new Error('音声 API への接続がタイムアウトしました。')), 30000);
            if (this.provider === 'openai') await this.startOpenAI();
            else await this.startGemini();
            clearTimeout(this.setupTimer);
            if (!this.closed) { this.ready = true; this.onReady(); }
        } catch (error) {
            if (!this.closed) this.fail(error);
        }
    }

    append(side, delta) {
        if (!delta || this.closed) return;
        if (side === 'source') this.sourceText += delta;
        else this.targetText += delta;
        // 原文と訳文は独立したストリーム。到着順で一文ずつ対応させない。
        this.onText(this.sourceText, this.targetText);
    }

    async startOpenAI() {
        const response = await fetch('https://api.openai.com/v1/realtime/translations/client_secrets', {
            method: 'POST',
            headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
            signal: this.abort.signal,
            body: JSON.stringify({
                expires_after: { anchor: 'created_at', seconds: 60 },
                session: {
                    model: 'gpt-realtime-translate',
                    audio: {
                        input: { transcription: { model: 'gpt-realtime-whisper' } },
                        output: { language: this.language },
                    },
                },
            }),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error?.message || `OpenAI: HTTP ${response.status}`);
        if (!body.value) throw new Error('OpenAI の接続用トークンを取得できませんでした。');
        if (this.closed) return;

        const pc = this.pc = new RTCPeerConnection();
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'failed') this.fail(new Error('OpenAI との音声接続が切れました。録音を開始し直してください。'));
        };
        // 翻訳音声のトラックを再生せず、字幕イベントのみを使用する。
        pc.addTrack(this.stream.getAudioTracks()[0], this.stream);
        const channel = this.channel = pc.createDataChannel('oai-events');
        channel.onmessage = ({ data }) => {
            try {
                const event = JSON.parse(data);
                if (event.type === 'session.input_transcript.delta') this.append('source', event.delta);
                if (event.type === 'session.output_transcript.delta') this.append('target', event.delta);
                if (event.type === 'error') this.fail(new Error(event.error?.message || 'OpenAI の翻訳に失敗しました。'));
                if (event.type === 'session.closed') {
                    if (this.stopping) this.finishDrain?.();
                    else this.fail(new Error('OpenAI のセッションが終了しました。録音を開始し直してください。'));
                }
            } catch (error) { this.fail(error); }
        };
        channel.onclose = () => {
            if (!this.closed) this.fail(new Error('OpenAI の字幕接続が切れました。'));
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const answer = await fetch('https://api.openai.com/v1/realtime/translations/calls', {
            method: 'POST',
            headers: { Authorization: `Bearer ${body.value}`, 'Content-Type': 'application/sdp' },
            body: offer.sdp,
            signal: this.abort.signal,
        });
        if (!answer.ok) {
            const text = await answer.text();
            throw new Error(`OpenAI 音声接続: HTTP ${answer.status} ${text.slice(0, 300)}`);
        }
        const sdp = await answer.text();
        if (this.closed) return;
        await pc.setRemoteDescription({ type: 'answer', sdp });
        await this.waitForReady(resolve => {
            if (channel.readyState === 'open') resolve();
            else channel.onopen = resolve;
        });
    }

    async startGemini() {
        this.ctx = new AudioContext({ sampleRate: 16000 });
        await this.ctx.resume();
        if (this.closed) return;
        const ws = this.ws = new WebSocket(
            'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' + encodeURIComponent(this.apiKey)
        );
        ws.binaryType = 'arraybuffer';
        await this.waitForReady(resolve => {
            ws.onopen = () => ws.send(JSON.stringify({ setup: {
                model: 'models/gemini-4-live-translate',
                inputAudioTranscription: {},
                outputAudioTranscription: {},
                generationConfig: {
                    responseModalities: ['AUDIO'],
                    translationConfig: { targetLanguageCode: this.language, echoTargetLanguage: false },
                },
            } }));
            ws.onmessage = ({ data }) => {
                try {
                    const event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
                    if (event.error) throw new Error(event.error.message || 'Gemini の翻訳に失敗しました。');
                    if (event.setupComplete) resolve();
                    const content = event.serverContent;
                    if (content) {
                        this.append('source', content.inputTranscription?.text);
                        this.append('target', content.outputTranscription?.text);
                        if (this.stopping && content.turnComplete) this.finishDrain?.();
                    }
                    if (event.goAway) this.onWarning('Gemini の接続がまもなく終了します。停止して開始し直してください。');
                } catch (error) { this.fail(error); }
            };
            ws.onerror = () => this.fail(new Error('Gemini に接続できません。API キー・利用権限・ネットワークを確認してください。'));
            ws.onclose = ({ code }) => {
                if (!this.closed) this.fail(new Error(`Gemini の接続が終了しました (${code})。録音を開始し直してください。`));
            };
        });
        if (this.closed) return;
        await this.ctx.audioWorklet.addModule('./pcm-worklet.js');
        if (this.closed) return;
        const node = this.node = new AudioWorkletNode(this.ctx, 'translation-pcm', {
            numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit',
        });
        this.inputNode = this.ctx.createMediaStreamSource(new MediaStream(this.stream.getAudioTracks()));
        this.inputNode.connect(node);
        node.port.onmessage = ({ data }) => {
            if (data.flushed) { this.finishCaptureFlush?.(); return; }
            if (this.audioEnded || this.closed || ws.readyState !== WebSocket.OPEN) return;
            if (ws.bufferedAmount > 1024 * 1024) {
                this.fail(new Error('音声の送信が追いつきません。ネットワークを確認して開始し直してください。'));
                return;
            }
            const audio = btoa(String.fromCharCode(...new Uint8Array(data)));
            ws.send(JSON.stringify({ realtimeInput: { audio: { data: audio, mimeType: 'audio/pcm;rate=16000' } } }));
        };
    }

    waitForReady(register) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('音声 API への接続がタイムアウトしました。')), 20000);
            const finish = () => { clearTimeout(timer); this.abort.signal.removeEventListener('abort', cancel); resolve(); };
            const cancel = () => { clearTimeout(timer); reject(new DOMException('接続を中止しました。', 'AbortError')); };
            if (this.abort.signal.aborted) { cancel(); return; }
            this.abort.signal.addEventListener('abort', cancel, { once: true });
            register(finish);
        });
    }

    async stop() {
        if (this.closed || this.stopping) return;
        this.stopping = true;
        if (this.node) {
            await new Promise(resolve => {
                const timer = setTimeout(() => {
                    this.onWarning('音声の末尾を送信できませんでした。');
                    resolve();
                }, 1000);
                this.finishCaptureFlush = () => { clearTimeout(timer); resolve(); };
                this.node.port.postMessage({ type: 'flush' });
            });
        }
        if (this.closed) return;
        this.audioEnded = true;
        this.stream?.getTracks().forEach(t => t.stop());
        if (!this.ready) { this.dispose(); return; }
        // 停止直後の訳文を取りこぼさないよう、終了イベントまで受信する。
        await new Promise(resolve => {
            const timer = setTimeout(() => {
                this.onWarning('翻訳の終了待ちがタイムアウトしました。末尾の訳文が欠けている可能性があります。');
                resolve();
            }, 10000);
            this.finishDrain = () => { clearTimeout(timer); resolve(); };
            if (this.provider === 'openai' && this.channel?.readyState === 'open') {
                this.channel.send(JSON.stringify({ type: 'session.close' }));
            } else if (this.provider === 'gemini' && this.ws?.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
            } else this.finishDrain();
        });
        this.dispose();
    }

    fail(error) {
        if (this.closed) return;
        this.dispose();
        this.onError(error);
    }

    dispose() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.setupTimer);
        this.finishCaptureFlush?.();
        this.finishDrain?.();
        this.abort.abort();
        this.stream?.getTracks().forEach(t => t.stop());
        if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
        this.inputNode?.disconnect();
        this.ctx?.close().catch(() => {});
        this.channel?.close();
        this.pc?.close();
        this.ws?.close();
        this.apiKey = null;
    }
}
