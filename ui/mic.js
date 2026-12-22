// Chuyển âm thanh micro thành mẫu 16 bit rồi gửi về trang.
class Mic extends AudioWorkletProcessor {
  process([input]) {
    const x = input[0];
    if (x) {
      const out = new Int16Array(x.length);
      let sum = 0;
      for (let i = 0; i < x.length; i++) { const s = Math.max(-1, Math.min(1, x[i])); out[i] = s * 32767; sum += s * s; }
      this.port.postMessage({ pcm: out, level: Math.sqrt(sum / x.length) }, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('mic', Mic);
