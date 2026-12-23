# Speech fixtures

Two real recordings the suite transcribes. Each is cut at utterance boundaries, so its reference text is exact. Both are CC BY 4.0.

- `en15.webm` (Opus, mono, 24 kbps, 15.02 s; Chrome's MediaRecorder format): LibriSpeech dev-clean, speaker 1272, chapter 141231, utterances 0018 to 0020, joined. LibriSpeech by Vassil Panayotov, Guoguo Chen, Daniel Povey and Sanjeev Khudanpur, CC BY 4.0 (<https://www.openslr.org/12>); the audio is from LibriVox, public domain. Reference: "a red haired mountain of a man with an apparently inexhaustible store of energy there could be little art in this last and final round of fencing just thrust and parry and victory to the stronger".
- `vi15.m4a` (AAC, mono, 32 kbps, 15.18 s; Expo's recorder format on Android): FLEURS, `vi_vn` dev, `2646439179284829458.wav`. FLEURS by Google, CC BY 4.0 (<https://huggingface.co/datasets/google/fleurs>). Reference: "Trước khi một tổ chức có thể sáng tạo, ban lãnh đạo cần phải tạo ra văn hóa sáng tạo cũng như chia sẻ kiến thức và sự tìm tòi của cả tập thể."

The silent clip and the 62 s clip are built by the tests from these, not stored.
