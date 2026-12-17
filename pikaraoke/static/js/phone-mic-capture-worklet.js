// Pack 256 mono S16LE frames per packet (5.33 ms at 48 kHz) regardless of the
// browser's render quantum size, transferring each completed buffer zero-copy.
class PhoneMicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sequence = 0;
    this.muted = false;
    this.stopped = false;
    this.startPacket();
    this.port.onmessage = ({ data }) => {
      if (data.stop) this.stopped = true;
      if (typeof data.muted === "boolean") this.muted = data.muted;
      if (this.muted) new Uint8Array(this.packet.buffer, 4).fill(0);
    };
  }

  startPacket() {
    this.packet = new DataView(new ArrayBuffer(4 + 256 * 2));
    this.packet.setUint32(0, this.sequence, true);
    this.offset = 4;
  }

  process(inputs, outputs) {
    const output = outputs[0][0];
    if (this.stopped) return false;
    const input = this.muted ? null : inputs[0]?.[0];
    for (let i = 0; i < output.length; i++) {
      const sample = input ? input[i] : 0;
      const pcm = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)));
      this.packet.setInt16(this.offset, pcm, true);
      this.offset += 2;
      if (this.offset === this.packet.byteLength) {
        const packet = this.packet.buffer;
        this.port.postMessage(packet, [packet]);
        this.sequence = (this.sequence + 1) >>> 0;
        this.startPacket();
      }
    }
    output.fill(0);
    return true;
  }
}

registerProcessor("phone-mic-capture", PhoneMicCaptureProcessor);
