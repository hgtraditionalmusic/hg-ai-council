// Chạy ở tiến trình riêng, vì mỗi lần nhận giọng chiếm CPU vài giây và có thể làm đứng giao diện.
const os = require('node:os');
const path = require('node:path');

const port = process.parentPort; // có khi được Electron mở
const reply = (m) => (port ? port.postMessage(m) : process.send(m));
const recognizers = new Map();

function load(dir, language) {
  if (!recognizers.has(language)) {
    recognizers.clear();
    const { OfflineRecognizer } = require('sherpa-onnx-node');
    const file = (n) => path.join(dir, n);
    recognizers.set(language, new OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        whisper: { encoder: file('turbo-encoder.int8.onnx'), decoder: file('turbo-decoder.int8.onnx'), language, task: 'transcribe' },
        tokens: file('turbo-tokens.txt'), numThreads: Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2))), provider: 'cpu', debug: 0,
      },
    }));
  }
  return recognizers.get(language);
}

function onMessage({ id, samples, language, dir }) {
  try {
    const r = load(dir, language);
    const s = r.createStream();
    // Mặc định thư viện cắt câu tiếng Việt nói nhanh vì giới hạn số chữ mỗi giây quá thấp.
    s.setOption('max_tokens_per_second', '16');
    s.acceptWaveform({ sampleRate: 16000, samples });
    r.decode(s);
    reply({ id, text: r.getResult(s).text });
  } catch (e) {
    reply({ id, error: e.message.split('\n')[0] });
  }
}
if (port) port.on('message', (e) => onMessage(e.data));
else process.on('message', onMessage);
