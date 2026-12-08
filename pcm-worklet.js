// AudioContext を 16kHz で作成し、100ms ごとの mono / PCM16 little-endian を送る。
class TranslationPcm extends AudioWorkletProcessor {
    constructor() {
        super();
        this.buffer = new ArrayBuffer(1600 * 2);
        this.view = new DataView(this.buffer);
        this.length = 0;
        this.flushed = false;
        this.port.onmessage = ({ data }) => {
            if (data.type !== 'flush') return;
            this.flushed = true;
            if (this.length) this.port.postMessage(this.buffer.slice(0, this.length * 2));
            this.length = 0;
            this.port.postMessage({ flushed: true });
        };
    }
    process([input]) {
        const channel = input?.[0];
        if (channel && !this.flushed) for (const sample of channel) {
            const value = Math.max(-1, Math.min(1, sample));
            this.view.setInt16(this.length++ * 2, value < 0 ? value * 32768 : value * 32767, true);
            if (this.length === 1600) {
                this.port.postMessage(this.buffer.slice(0));
                this.length = 0;
            }
        }
        return true;
    }
}
registerProcessor('translation-pcm', TranslationPcm);
