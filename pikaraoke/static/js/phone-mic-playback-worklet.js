// A packet is a little-endian uint32 sequence number followed by 256 mono S16 samples.
const FRAMES = 256;
const PRELOAD = 3;
const BURST_PRELOAD = 8;
const FADE = 48;

class PhoneMicPlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.packets = new Map();
    this.next = null;
    this.depth = 0; // Packet span including gaps, so reordering preserves timing.
    this.offset = 0;
    this.playing = false;
    this.started = false;
    this.stopped = false;
    this.trim = false;
    this.preload = PRELOAD;
    this.recovery = 0;
    this.arrivals = 0;
    this.last = 0;
    this.silent = true;
    this.fadeLeft = 0;
    this.frames = 0;
    this.resetMetrics();
    this.port.onmessage = ({ data }) => {
      if (data === "stop") {
        this.stopped = true;
        this.packets.clear();
      } else if (
        !this.stopped &&
        data instanceof ArrayBuffer &&
        data.byteLength === 4 + FRAMES * 2
      ) {
        this.enqueue(new DataView(data));
      }
    };
  }

  enqueue(packet) {
    const seq = packet.getUint32(0, true);
    if (this.next === null) this.next = seq;
    let ahead = (seq - this.next) | 0; // Signed subtraction handles uint32 rollover.
    if (ahead < 0 && !this.started && this.depth - ahead <= this.preload) {
      this.next = seq;
      this.depth -= ahead;
      ahead = 0;
    }
    if (ahead < 0 || this.packets.has(seq)) {
      this.dropped++;
      return;
    }
    this.packets.set(seq, packet);
    this.depth = Math.max(this.depth, ahead + 1);
    this.arrivals++;
    if (this.recovery && this.arrivals > PRELOAD + 2) this.recovery = 3;
    if (this.depth > this.preload + 2 || (this.trim && this.depth > this.preload)) {
      // Jump straight to the newest window rather than looping over missing IDs.
      this.trim = false;
      this.next = (this.next + this.depth - this.preload) >>> 0;
      this.depth = this.preload;
      this.offset = 0;
      this.silent = null;
      for (const id of this.packets.keys()) {
        if (((id - this.next) | 0) < 0) {
          this.packets.delete(id);
          this.dropped++;
        }
      }
    }
  }

  resetMetrics() {
    this.queued = this.observations = this.concealed = this.dropped = 0;
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    this.arrivals = 0;
    const output = outputs[0][0];
    if (!this.playing && this.depth >= this.preload) {
      this.playing = this.started = true;
    }
    if (this.playing && this.depth) {
      this.queued += this.depth * FRAMES - this.offset;
      this.observations++;
    }

    for (let i = 0; i < output.length; ) {
      if (!this.depth) this.playing = false;
      const packet = this.playing && this.packets.get(this.next);
      const count = Math.min(output.length - i, FRAMES - this.offset);
      const silent = !packet;
      if (silent && this.started) this.concealed += count;
      if (this.silent !== silent) {
        this.silent = silent;
        this.fadeFrom = this.last;
        this.fadeLeft = FADE;
      }
      for (let j = 0; j < count; j++) {
        let value = packet ? packet.getInt16(4 + 2 * (this.offset + j), true) / 32768 : 0;
        if (this.fadeLeft > 0) value += (this.fadeFrom - value) * (--this.fadeLeft / FADE);
        output[i++] = value;
        this.last = value;
      }
      if (!this.playing) continue;
      this.offset += count;
      if (this.offset === FRAMES) {
        this.packets.delete(this.next);
        this.next = (this.next + 1) >>> 0;
        this.depth--;
        this.offset = 0;
      }
    }

    this.frames += output.length;
    if (this.frames >= sampleRate / 2) {
      this.frames -= sampleRate / 2;
      // Temporarily widen preload up to 43 ms when >10% of a half-second drops.
      if (this.concealed > sampleRate / 20 && this.observations) this.recovery = 3;
      else if (this.recovery) this.recovery--;
      this.preload = this.recovery ? BURST_PRELOAD : PRELOAD;
      this.trim =
        this.observations && this.queued / this.observations > (this.preload + 0.5) * FRAMES;
      this.port.postMessage({
        buffer_ms: this.observations ? (this.queued * 1000) / (this.observations * sampleRate) : null,
        concealed_samples: this.concealed,
        dropped_packets: this.dropped,
      });
      this.resetMetrics();
    }
    return true;
  }
}

registerProcessor("phone-mic-playback", PhoneMicPlayback);
