// Both senders use the same chirp timing. Raw probe captures stay on the
// phone for matching on the main thread, outside the audio callback.
class PhoneMicPingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.references = null;
    this.port.onmessage = ({ data }) => this.command(data);
  }

  command({ references, pingId }) {
    this.references = references;
    this.pingId = pingId;
    this.index = 0;
    this.nextFrame = null;
    this.interval = Math.round(sampleRate * 0.5);
    this.windowLength = Math.round(sampleRate * 0.475);
    this.capture = new Float32Array(this.windowLength);
  }

  process(inputs, outputs) {
    const output = outputs[0][0];
    output.fill(0);
    if (!this.references) return true;
    if (this.nextFrame === null) {
      // Give the RTP encoder time to start pulling the replacement track.
      this.nextFrame = currentFrame + Math.round(sampleRate * 0.15);
    }

    const input = inputs[0]?.[0];
    for (let i = 0; i < output.length; i++) {
      const offset = currentFrame + i - this.nextFrame;
      if (offset < 0) continue;
      const reference = this.references[this.index];
      if (offset < reference.length) output[i] = reference[offset];
      if (offset < this.windowLength && input) this.capture[offset] = input[i];
      if (offset === this.windowLength - 1) {
        this.port.postMessage(
          { pingId: this.pingId, index: this.index, capture: this.capture },
          [this.capture.buffer],
        );
        this.index++;
        if (this.index === this.references.length) {
          this.references = null;
          this.capture = null;
          break;
        }
        this.nextFrame += this.interval;
        this.capture = new Float32Array(this.windowLength);
      }
    }
    return true;
  }
}

registerProcessor("phone-mic-ping", PhoneMicPingProcessor);

// Pack 256 mono S16LE frames per packet (5.33 ms at 48 kHz) regardless of the
// browser's render quantum size, transferring each completed buffer zero-copy.
class PhoneMicCaptureProcessor extends PhoneMicPingProcessor {
  constructor() {
    super();
    this.sequence = 0;
    this.muted = false;
    this.stopped = false;
    this.startPacket();
  }

  startPacket() {
    this.packet = new DataView(new ArrayBuffer(4 + 256 * 2));
    this.packet.setUint32(0, this.sequence, true);
    this.offset = 4;
  }

  command(data) {
    if (data.stop) this.stopped = true;
    if (typeof data.muted === "boolean") this.muted = data.muted;
    const cancelled = data.cancelPing != null && data.cancelPing === this.pingId;
    if (this.stopped || this.muted || cancelled) {
      this.references = null;
      this.capture = null;
      new Uint8Array(this.packet.buffer, 4).fill(0);
    } else if (data.references) {
      new Uint8Array(this.packet.buffer, 4).fill(0);
      super.command(data);
    }
  }

  process(inputs, outputs) {
    const output = outputs[0][0];
    if (this.stopped) return false;
    let input = this.muted ? null : inputs[0]?.[0];
    if (this.references) {
      // Substitute the reference at the point where live samples enter the
      // packetizer. Never play either signal through the phone's speaker.
      super.process(inputs, outputs);
      input = output;
    }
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
