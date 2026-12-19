/* 音声はブラウザから各社の API へ直接送信する。翻訳音声は再生しない。 */
class TranslationAudioInput {
    constructor({ source, onEnded }) {
        this.source = source;
        this.onEnded = onEnded;
        this.streams = [];
        this.nodes = [];
        this.closed = false;
    }

    async capture(request) {
        const stream = await request;
        if (this.closed) { stream.getTracks().forEach(t => t.stop()); return null; }
        this.streams.push(stream);
        for (const track of stream.getTracks()) {
            track.addEventListener('ended', () => { if (!this.closed) this.onEnded(); });
        }
        return stream;
    }

    async start() {
        try {
            if (!window.isSecureContext || !navigator.mediaDevices) throw new Error('HTTPS または localhost で開いてください。');
            const needsTab = this.source !== 'microphone';
            if (needsTab && !navigator.mediaDevices.getDisplayMedia) {
                throw new Error('このブラウザは音声共有に対応していません。デスクトップ版 Chrome を使用してください。');
            }
            // 画面共有は最初のユーザー操作から直接呼び出す。
            const shared = needsTab ? await this.capture(navigator.mediaDevices.getDisplayMedia({
                video: true, audio: true, systemAudio: 'include',
            })) : null;
            if (this.closed) return null;
            if (shared && !shared.getAudioTracks().length) {
                throw new Error('音声が共有されていません。共有ダイアログで音声の共有を有効にしてください。');
            }
            const microphone = this.source !== 'tab' ? await this.capture(navigator.mediaDevices.getUserMedia({
                audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
            })) : null;
            if (this.closed) return null;
            if (this.source !== 'both') return shared || microphone;

            this.ctx = new AudioContext();
            await this.ctx.resume();
            if (this.closed) return null;
            this.destination = this.ctx.createMediaStreamDestination();
            this.destination.channelCount = 1;
            for (const stream of [shared, microphone]) {
                const input = this.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
                const gain = this.ctx.createGain();
                gain.gain.value = 0.5; // 2入力が重なっても振幅が飽和しないようにする。
                input.connect(gain).connect(this.destination);
                this.nodes.push(input, gain);
            }
            this.streams.push(this.destination.stream);
            return this.destination.stream;
        } catch (error) {
            this.dispose();
            throw error;
        }
    }

    dispose() {
        if (this.closed) return;
        this.closed = true;
        this.streams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
        this.nodes.forEach(node => node.disconnect());
        this.ctx?.close().catch(() => {});
    }
}

class RealtimeTranslation {
    constructor({ provider, apiKey, language, source, stream, onText, onReady, onEnded, onError, onWarning }) {
        Object.assign(this, { provider, apiKey, language, source, stream, onText, onReady, onEnded, onError, onWarning });
        this.abort = new AbortController();
        this.sourceText = '';
        this.targetText = '';
        this.closed = false;
        this.ready = false;
        this.paused = false;
    }

    // 接続は維持し、音声だけを止める。OpenAI には無音が届き、Gemini には送信しない。
    setPaused(paused) {
        this.paused = paused;
        this.stream?.getAudioTracks().forEach(track => { track.enabled = !paused; });
    }

    async start() {
        try {
            if (!this.stream) {
                this.audioInput = new TranslationAudioInput({ source: this.source, onEnded: this.onEnded });
                const stream = await this.audioInput.start();
                if (this.closed) return;
                this.stream = stream;
            }
            if (this.closed) return;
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
                    this.fail(new Error('OpenAI のセッションが終了しました。録音を開始し直してください。'));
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
                    }
                    if (event.goAway) this.onWarning('Gemini の接続がまもなく終了します。停止して開始し直してください。');
                } catch (error) { this.fail(error); }
            };
            // error イベントには理由が入らないため、直後の close の理由を使う。
            ws.onerror = () => {};
            ws.onclose = ({ code, reason }) => {
                if (this.closed) return;
                const detail = (reason || '詳細なし').replaceAll(this.apiKey, '[キー非表示]');
                const phase = this.ready ? '音声送信中' : '接続設定中';
                console.warn('[VoiceTranslate] Gemini 切断', { code, reason: detail, phase });
                this.fail(new Error(`Gemini の接続が終了しました (${code} / ${phase}): ${detail}`));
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
            if (this.closed || this.paused || ws.readyState !== WebSocket.OPEN) return;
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

    stop() {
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
        this.abort.abort();
        this.stream?.getTracks().forEach(t => t.stop());
        this.audioInput?.dispose();
        if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); }
        this.inputNode?.disconnect();
        this.ctx?.close().catch(() => {});
        this.channel?.close();
        this.pc?.close();
        this.ws?.close();
        this.apiKey = null;
    }
}
