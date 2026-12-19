import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const code = await readFile(new URL('../realtime.js', import.meta.url), 'utf8');

function harness({ capture, tokenError = false, autoSetup = true } = {}) {
    const calls = [], errors = [], texts = [], warnings = [], sockets = [], nodes = [], pcs = [], contexts = [], captures = [];
    const track = () => ({ stopped: false, listeners: {}, stop() { this.stopped = true; }, addEventListener(type, listener) { this.listeners[type] = listener; } });
    const audio = track(), video = track();
    const stream = { getTracks: () => [audio, video], getAudioTracks: () => [audio] };
    class Socket {
        static OPEN = 1;
        constructor(url) {
            this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = []; sockets.push(this);
            queueMicrotask(() => this.onopen?.());
        }
        emit(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
        send(data) {
            const message = JSON.parse(data); this.sent.push(message);
            if (message.setup && autoSetup) queueMicrotask(() => this.emit({ setupComplete: {} }));
            if (message.realtimeInput?.audioStreamEnd) queueMicrotask(() => {
                this.emit({ serverContent: { outputTranscription: { text: '末尾' }, turnComplete: true } });
            });
        }
        close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    }
    class Peer {
        constructor() { pcs.push(this); }
        addTrack(track) { this.track = track; }
        createDataChannel() {
            this.channel = {
                readyState: 'connecting', sent: [],
                send: data => {
                    const message = JSON.parse(data); this.channel.sent.push(message);
                    if (message.type === 'session.close') queueMicrotask(() => {
                        this.emit({ type: 'session.output_transcript.delta', delta: '末尾' });
                        this.emit({ type: 'session.closed' });
                    });
                },
                close: () => { this.channel.readyState = 'closed'; this.channel.onclose?.(); },
            };
            return this.channel;
        }
        emit(event) { this.channel.onmessage({ data: JSON.stringify(event) }); }
        async createOffer() { return { sdp: 'offer-sdp' }; }
        async setLocalDescription() {}
        async setRemoteDescription(description) {
            this.answer = description;
            this.channel.readyState = 'open'; this.channel.onopen?.();
        }
        close() { this.closed = true; }
    }
    class Context {
        constructor() { this.audioWorklet = { addModule: async url => { this.module = url; } }; this.inputs = []; this.gains = []; contexts.push(this); }
        async resume() {}
        async close() { this.closed = true; }
        createMediaStreamSource(stream) {
            const node = { stream, connect(target) { this.target = target; return target; }, disconnect() { this.disconnected = true; } };
            this.inputs.push(node); return node;
        }
        createGain() {
            const node = { gain: { value: 1 }, connect(target) { this.target = target; return target; }, disconnect() { this.disconnected = true; } };
            this.gains.push(node); return node;
        }
        createMediaStreamDestination() {
            const mixed = track();
            return { stream: { getTracks: () => [mixed], getAudioTracks: () => [mixed] } };
        }
    }
    class Worklet {
        constructor(ctx, name, options) {
            this.ctx = ctx; this.options = options; nodes.push(this);
            this.port = { postMessage: () => queueMicrotask(() => {
                this.port.onmessage?.({ data: new ArrayBuffer(12) });
                this.port.onmessage?.({ data: { flushed: true } });
            }) };
        }
        disconnect() {}
    }
    const context = vm.createContext({
        window: { isSecureContext: true },
        navigator: { mediaDevices: {
            getUserMedia: options => { captures.push(['microphone', options]); return capture ? capture('microphone') : Promise.resolve(stream); },
            getDisplayMedia: options => { captures.push(['tab', options]); return capture ? capture('tab') : Promise.resolve(stream); },
        } },
        fetch: async (url, options) => {
            calls.push({ url, options });
            if (url.endsWith('client_secrets')) return Response.json(tokenError ? { error: { message: 'キーが無効です' } } : { value: 'ephemeral-test-token' }, { status: tokenError ? 401 : 200 });
            return new Response('answer-sdp');
        },
        RTCPeerConnection: Peer, WebSocket: Socket, AudioContext: Context, AudioWorkletNode: Worklet,
        MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
        AbortController, DOMException, TextDecoder, Uint8Array, setTimeout, clearTimeout, btoa, console: { warn() {} },
    });
    vm.runInContext(code, context);
    const Session = vm.runInContext('RealtimeTranslation', context);
    let ready = false;
    const create = (provider = 'openai', source = 'microphone') => new Session({
        provider, source, apiKey: 'test-user-key', language: 'ja',
        onText: (en, ja) => texts.push([en, ja]), onReady: () => { ready = true; },
        onEnded() {}, onError: error => errors.push(error.message), onWarning: text => warnings.push(text),
    });
    const Input = vm.runInContext('TranslationAudioInput', context);
    return { create, Input, context, calls, errors, texts, warnings, sockets, nodes, pcs, contexts, captures, audio, video, get ready() { return ready; } };
}

test('OpenAI: 翻訳専用接続・原文取得・差分の連結・即時停止', async () => {
    const h = harness(), session = h.create();
    await session.start();
    assert.equal(h.ready, true);
    const request = JSON.parse(h.calls[0].options.body);
    assert.equal(request.session.model, 'gpt-realtime-translate');
    assert.equal(request.session.audio.input.transcription.model, 'gpt-realtime-whisper');
    assert.equal(request.session.audio.output.language, 'ja');
    assert.equal(h.calls[1].options.headers.Authorization, 'Bearer ephemeral-test-token');
    h.pcs[0].emit({ type: 'session.output_transcript.delta', delta: 'こんにちは' });
    h.pcs[0].emit({ type: 'session.input_transcript.delta', delta: 'Hello' });
    h.pcs[0].emit({ type: 'session.input_transcript.delta', delta: ' world' });
    assert.deepEqual(h.texts.at(-1), ['Hello world', 'こんにちは']);
    session.stop();
    h.pcs[0].emit({ type: 'session.output_transcript.delta', delta: '末尾' });
    assert.deepEqual(h.texts.at(-1), ['Hello world', 'こんにちは']);
    assert.equal(h.pcs[0].channel.sent.length, 0);
    assert.equal(h.audio.stopped, true);
    assert.equal(h.video.stopped, true);
    assert.equal(h.pcs[0].closed, true);
    assert.equal(session.apiKey, null);
    assert.deepEqual(h.errors, []);
    assert.deepEqual(h.warnings, []);
});

test('OpenAI: 認証失敗は表示し、取得済みの音声を解放する', async () => {
    const h = harness({ tokenError: true }), session = h.create();
    await session.start();
    assert.deepEqual(h.errors, ['キーが無効です']);
    assert.equal(h.audio.stopped, true);
    assert.equal(h.ready, false);
    assert.equal(h.pcs.length, 0);
});

test('Gemini: 専用モデル・16kHz音声・原文と訳文・即時停止', async () => {
    const h = harness(), session = h.create('gemini');
    await session.start();
    assert.equal(h.ready, true);
    assert.equal(h.calls.length, 0);
    const socket = h.sockets[0];
    assert.equal(new URL(socket.url).searchParams.get('key'), 'test-user-key');
    assert.equal(socket.sent[0].setup.model, 'models/gemini-4-live-translate');
    assert.equal(socket.sent[0].setup.generationConfig.translationConfig.targetLanguageCode, 'ja');
    assert.equal(h.nodes[0].options.channelCount, 1);
    socket.emit({ serverContent: { outputTranscription: { text: '日本語' } } });
    socket.emit({ serverContent: { inputTranscription: { text: 'English' } } });
    assert.deepEqual(h.texts.at(-1), ['English', '日本語']);
    h.nodes[0].port.onmessage({ data: new ArrayBuffer(3200) });
    assert.equal(socket.sent.at(-1).realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
    session.stop();
    socket.emit({ serverContent: { outputTranscription: { text: '停止後' } } });
    assert.deepEqual(h.texts.at(-1), ['English', '日本語']);
    assert.equal(socket.sent.some(m => m.realtimeInput?.audioStreamEnd), false);
    assert.equal(h.nodes[0].ctx.closed, true);
    assert.equal(socket.readyState, 3);
    assert.deepEqual(h.errors, []);
});

test('一時停止: 接続を保ったまま音声を止め、再開で送信を戻す', async () => {
    const h = harness(), openai = h.create();
    await openai.start();
    openai.setPaused(true);
    assert.equal(h.audio.enabled, false);
    assert.equal(h.audio.stopped, false);
    assert.equal(h.pcs[0].closed, undefined);
    openai.setPaused(false);
    assert.equal(h.audio.enabled, true);
    openai.stop();

    const g = harness(), gemini = g.create('gemini');
    await gemini.start();
    const socket = g.sockets[0], sent = socket.sent.length;
    gemini.setPaused(true);
    g.nodes[0].port.onmessage({ data: new ArrayBuffer(3200) });
    assert.equal(socket.sent.length, sent);
    assert.equal(socket.readyState, 1);
    gemini.setPaused(false);
    g.nodes[0].port.onmessage({ data: new ArrayBuffer(3200) });
    assert.equal(socket.sent.length, sent + 1);
    gemini.stop();
    assert.deepEqual([...h.errors, ...g.errors], []);
});

test('入力許可待ちで停止しても、後から取得したマイクを解放する', async () => {
    let grant;
    const h = harness({ capture: () => new Promise(resolve => { grant = resolve; }) });
    const session = h.create();
    const starting = session.start();
    await session.stop();
    let stopped = false;
    grant({ getTracks: () => [{ stop() { stopped = true; }, addEventListener() {} }] });
    await starting;
    assert.equal(stopped, true);
    assert.equal(h.calls.length, 0);
    assert.deepEqual(h.errors, []);
});

test('共有対象に音声がない場合はAPIに接続しない', async () => {
    let stopped = false;
    const h = harness({ capture: async () => ({ getAudioTracks: () => [], getTracks: () => [{ stop() { stopped = true; }, addEventListener() {} }] }) });
    const session = h.create('gemini', 'tab');
    await session.start();
    assert.equal(stopped, true);
    assert.match(h.errors[0], /音声が共有されていません/);
    assert.equal(h.sockets.length, 0);
});

test('Gemini: setupComplete 前は音声を送らず、停止で接続待ちを解除する', async () => {
    const h = harness({ autoSetup: false }), session = h.create('gemini');
    const starting = session.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.nodes.length, 0);
    await session.stop();
    await starting;
    assert.equal(h.sockets[0].readyState, 3);
    assert.deepEqual(h.errors, []);
});

test('字幕接続の切断はエラーとして扱い、音声と接続を解放する', async () => {
    const h = harness(), session = h.create('gemini');
    await session.start();
    h.sockets[0].onclose({ code: 1008 });
    assert.match(h.errors[0], /1008/);
    assert.equal(h.audio.stopped, true);
    assert.equal(h.nodes[0].ctx.closed, true);
});

test('両方: 共有音声とマイクを1つの音声トラックに混ぜ、停止時に全入力を解放する', async () => {
    const h = harness();
    const input = new h.Input({ source: 'both', onEnded() {} });
    const stream = await input.start();
    assert.deepEqual(h.captures.map(([source]) => source), ['tab', 'microphone']);
    assert.equal(h.captures[0][1].systemAudio, 'include');
    assert.equal(stream.getAudioTracks().length, 1);
    const mixer = h.contexts[0];
    assert.equal(mixer.inputs.length, 2);
    assert.equal(mixer.gains.every(node => node.gain.value === 0.5), true);
    assert.equal(mixer.inputs.every(node => mixer.gains.includes(node.target)), true);
    input.dispose();
    assert.equal(h.audio.stopped, true);
    assert.equal(stream.getAudioTracks()[0].stopped, true);
    assert.equal(mixer.closed, true);
    assert.equal(mixer.inputs.every(node => node.disconnected), true);
});

test('両方: マイク拒否時に取得済みの共有音声を解放する', async () => {
    let stopped = false;
    const shared = { getAudioTracks: () => [{}], getTracks: () => [{ stop() { stopped = true; }, addEventListener() {} }] };
    const h = harness({ capture: async source => {
        if (source === 'tab') return shared;
        throw new Error('マイク拒否');
    } });
    const input = new h.Input({ source: 'both', onEnded() {} });
    await assert.rejects(input.start(), /マイク拒否/);
    assert.equal(stopped, true);
});

test('両方: マイク許可待ちの即時停止後に取得したストリームも解放する', async () => {
    let grant, sharedStopped = false, microphoneStopped = false;
    const sharedTrack = { stop() { sharedStopped = true; }, addEventListener() {} };
    const microphoneTrack = { stop() { microphoneStopped = true; }, addEventListener() {} };
    const h = harness({ capture: source => source === 'tab'
        ? Promise.resolve({ getTracks: () => [sharedTrack], getAudioTracks: () => [sharedTrack] })
        : new Promise(resolve => { grant = resolve; }) });
    const input = new h.Input({ source: 'both', onEnded() {} });
    const starting = input.start();
    await new Promise(resolve => setImmediate(resolve));
    input.dispose();
    assert.equal(sharedStopped, true);
    grant({ getTracks: () => [microphoneTrack], getAudioTracks: () => [microphoneTrack] });
    assert.equal(await starting, null);
    assert.equal(microphoneStopped, true);
    assert.equal(h.contexts.length, 0);
});

test('Gemini 1007: サーバーの理由と段階を残し、キーを含めない', async () => {
    const h = harness({ autoSetup: false }), session = h.create('gemini');
    const starting = session.start();
    await new Promise(resolve => setImmediate(resolve));
    h.sockets[0].onclose({ code: 1007, reason: 'Invalid argument test-user-key' });
    await starting;
    assert.match(h.errors[0], /1007.*接続設定中.*Invalid argument/);
    assert.equal(h.errors[0].includes('test-user-key'), false);
    assert.equal(h.audio.stopped, true);
});

test('PCM: 100msの音声を振幅制限してlittle-endianで符号化する', async () => {
    let Processor;
    const chunks = [];
    const context = vm.createContext({
        AudioWorkletProcessor: class { constructor() { this.port = { postMessage: value => chunks.push(value) }; } },
        registerProcessor(name, implementation) { assert.equal(name, 'translation-pcm'); Processor = implementation; },
        ArrayBuffer, DataView,
    });
    vm.runInContext(await readFile(new URL('../pcm-worklet.js', import.meta.url), 'utf8'), context);
    const processor = new Processor();
    const samples = new Float32Array(1600);
    samples.set([-2, -1, 0, 1, 2]);
    processor.process([[samples.subarray(0, 5)]]);
    assert.equal(chunks.length, 0);
    processor.process([[samples.subarray(5)]]);
    assert.equal(chunks.length, 1);
    assert.deepEqual([...new Int16Array(chunks[0]).subarray(0, 5)], [-32768, -32768, 0, 32767, 32767]);
});
