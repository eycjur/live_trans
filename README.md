# Live Trans

英語の会議・動画をリアルタイムで文字起こし・翻訳する、静的サイトとして配信できるアプリです。

## 音声翻訳モデル

画面上部の「翻訳モデル」で切り替えます。録音中はモデル・翻訳先を固定し、停止してから切り替えます。

| モード | 接続・出力 |
|---|---|
| OpenAI · GPT Realtime Translate | `gpt-realtime-translate` に WebRTC 接続。原文の取得に `gpt-realtime-whisper` も設定します |
| Google · Gemini 4 Live Translate | `gemini-4-live-translate` に WebSocket 接続。16kHz / mono / PCM16 の音声を100msごとに送信します |
| 従来方式 · AI Gateway / Chrome AI | Web Speech API または Gateway で文字起こしし、Chrome AI または Gateway の言語モデルで翻訳します |

OpenAI / Gemini モードでは、原文と訳文を受信するたびに表示します。両者の区切り・到着順は一致しないため、録音1回を1ブロックとして別々に更新します。翻訳音声は再生しませんが、API は音声も生成するため、その利用料金は発生します。OpenAI の原文文字起こしに伴う料金も利用先で確認してください。

## 起動・利用

```bash
npx serve .
```

1. `http://localhost:3000` をデスクトップ版 Chrome で開きます。
2. 翻訳モデルを選び、「⚙ 設定」でそのサービスの API キーを保存します。OpenAI と Gemini のキーは個別に保持します。それぞれのモデルの利用権限と課金設定が必要です。
3. 音声入力と翻訳先を選び、「録音開始」を押します。
4. 「録音停止」後は残りの訳文を受信して接続を閉じます。終了待ちがタイムアウトした場合は警告を表示します。

音声入力は以下から選べます。

- **マイク**：マイクの使用を許可し、英語で話してください。
- **タブ音声**：共有ダイアログで会議・動画のタブを選び、「タブの音声も共有」を有効にしてください。共有映像は翻訳サービスへ送りません。音声が含まれない共有はエラーにします。

タブ音声の対応はブラウザ・OS・共有対象によって異なります。Zoom などネイティブアプリの音声を必ず取得できるわけではありません。`file://` ではなく、localhost または HTTPS で利用してください。

「クリア」は現在の表示を削除します。録音中でも以後に届く字幕は表示されます。「コピー」は現在表示されている原文・訳文をまとめてコピーします。

## API キーと音声の扱い

- バックエンドは不要です。OpenAI / Gemini の通常の API キーは AES-GCM で暗号化して localStorage に保存します。取り出し不可の暗号鍵は IndexedDB に保存します。
- 暗号化は localStorage の値だけが流出した場合の保護です。同じオリジンのスクリプトやブラウザ拡張機能などからの利用を防ぐものではありません。接続中は復号したキーをメモリ上で使用します。
- OpenAI はブラウザから通常のキーで短期トークンを発行し、そのトークンで WebRTC 接続します。Gemini は API キーを使って Google の WSS エンドポイントへ直接接続します。いずれも通常のキーをコードに埋め込みません。
- 音声は選択したサービスへ直接送信されます。アプリ自身は音声や字幕をサーバーに保存せず、字幕は再読み込みで消えます。各サービス側のデータ取り扱いは各社の利用条件に従います。
- 使用後は対象モデルを選び、設定の「削除」でキーを削除できます。サイトデータ全体を消すと、各キーと暗号鍵も削除されます。IndexedDB だけを消した場合はキーを保存し直してください。

## Pages への配置

Cloudflare Pages、GitHub Pages などの静的ホスティングで、次の3ファイルを同じ階層に配置します。ビルド処理・サーバー・環境変数は不要です。

```text
index.html       # 画面・設定保存・従来の Gateway / Chrome AI モード
realtime.js      # OpenAI / Gemini の接続と字幕ストリーム
pcm-worklet.js   # Gemini に送る音声の PCM16 変換
```

サブディレクトリで配信する場合も相対パスで読み込みます。利用者は自分のブラウザで API キーを設定します。保存済みキーは配信元のオリジンごとに別管理です。

## 従来の AI Gateway / Chrome AI モード

「従来方式」を選ぶと、設定に Gateway のキーと文字起こし・翻訳のモデル選択が表示されます。

- Gateway キーを保存すると、対応モデルを一覧から取得します。
- 文字起こしの既定：`microsoft/mai-transcribe-2-streaming`
- 翻訳の既定：`google/gemini-3.5-flash-lite`
- ストリーミング文字起こしには AI SDK（`ai`、`@ai-sdk/gateway`）を esm.sh から読み込みます。
- キーがない場合は Web Speech API と Chrome 内蔵翻訳 API を利用します。Chrome 内蔵翻訳 API は新旧両方式に対応し、利用できないブラウザでは警告を表示します。言語モデルの準備が必要な場合はダウンロードボタンを表示します。
- 従来方式の音声入力はマイクのみです。

## 検証

Node.js 22 以降で、外部 API を呼ばないテストを実行できます。

```bash
node --test tests/*.test.mjs
```

接続先・送信設定・字幕イベント・停止後の受信・キャンセル・PCM 変換をモックで検証します。実モデルでの翻訳品質、接続権限、CORS、実マイク・タブ共有は有効な API キーを設定したブラウザで別途確認してください。

API 仕様：[OpenAI Realtime Translation](https://developers.openai.com/api/docs/guides/realtime-translation)、[Gemini Live Translation](https://aistudio.google.com/docs/live-api/live-translate)
