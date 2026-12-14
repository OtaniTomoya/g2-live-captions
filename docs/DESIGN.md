# 設計メモ（骨組み）

状態: **骨組み。Codex の敵対的レビュー待ち。** 中身はまだ書いていない（関数は型と空実装だけ）。

## 1. 目的

IRIS の代わりに、**使う AI モデルと API キーを自分で決められる** Even G2 アプリを作る。

- 日本語の会話をリアルタイムで字幕にしてグラスに出す
- タップしたときだけ、直前の会話をもとに AI の回答案・要約をグラスに出す
- モデル名・接続先（Base URL）・キーは設定画面で入れる。OpenAI 互換 API なら何でも使える

やらないこと（最小版では）: 翻訳の常時表示、会議メモの自動保存、ストア公開、他人への配布。

## 2. Even Hub の前提（公式ドキュメントで確認したこと）

| 項目 | 内容 |
|---|---|
| アプリの形 | Vite + TypeScript の Web アプリ。スマホの Even アプリ内 WebView で動き、グラスは表示先 |
| SDK | `@evenrealities/even_hub_sdk` 0.0.16。`waitForEvenAppBridge()` で bridge を取る |
| マイク | `bridge.audioControl(true, AudioInputSource.Glasses / Phone)`。`onEvenHubEvent` の `audioEvent.audioPcm`（Uint8Array）に **16 kHz / s16le / mono** の PCM が届く。グラスのマイクは `createStartUpPageContainer` の後でないと開けない。`speakerRole`（self / other / unknown）も付く |
| 表示 | 576×288、緑16階調、フォント固定、左上寄せのみ。テキストコンテナは最大8、入力を受けるのは1つだけ。作成時1000字・更新時2000字まで。1行27px |
| 日本語 | `@evenrealities/pretext` のフォント幅表で、かな・漢字・句読点が全角20pxで入っている → 1行約27字。**実機で要確認** |
| 入力 | テンプル/リングの単押し・ダブル・上下スワイプ・長押し（開始/離す） |
| 通信 | fetch / XHR / WebSocket 可。`app.json` の `network` whitelist に完全なオリジンを列挙し、さらに相手が CORS を返す必要がある |
| 寿命 | 画面ロックやバックグラウンドで JS・WebSocket・音声取得が止まりうる。復帰時に作り直す前提 |
| 実機で試す | Even アプリで Developer Mode → `npm run dev` → `evenhub qr` で QR → Even Hub タブで Scan QR |
| 常用 | `evenhub pack` で .ehpk → 開発者ポータルに Private build としてアップ → アプリの Me → Apps → Private builds からインストール |

## 3. 構成

```
 G2 マイク ──PCM 16k──▶ [WebView: このアプリ] ──WebSocket──▶ 音声認識 (Deepgram 既定)
                              │  ▲
                              │  └── 字幕テキスト
                              ├──── HTTPS (SSE) ─────────▶ LLM（OpenAI 互換、モデル自由）
                              ▼
                     グラス表示（字幕 + AI 欄）
```

**中継サーバーは置かない（推奨案）。** キーはスマホの中（`bridge.setLocalStorage`）にだけ置き、アプリから各 API に直接つなぐ。

- 利点: サーバー代ゼロ、運用なし、キーが自分のスマホから出ない（送り先は各 API だけ）
- 欠点: CORS を返さない API は使えない。`app.json` の whitelist に載せたオリジンにしか繋がらないので、接続先を増やすたびに whitelist を足して pack し直す
- 逃げ道: CORS で詰まる API が出たら、そのときだけ Cloudflare Worker などの薄い中継を足す（キーは中継側の秘密変数に置く）。インターフェースは `baseUrl` を差し替えるだけで済む形にしておく

## 4. モジュール

| ファイル | 役割 |
|---|---|
| `src/main.ts` | 起動。bridge 取得 → 設定読み込み → グラス画面作成 → マイク開始 → 各部品をつなぐ。復帰時の作り直し |
| `src/config.ts` | 設定の型・既定値・検証・保存（`setLocalStorage`）。キーを含む値を表示・ログに出さないための `redact` |
| `src/audio/pcm.ts` | PCM の型、フレーム化、音量（RMS）、WAV 化（チャンク方式の STT 用） |
| `src/stt/types.ts` | 音声認識の共通インターフェース `SttEngine`（push PCM → partial / final イベント） |
| `src/stt/deepgram.ts` | Deepgram ストリーミング（WebSocket、`Sec-WebSocket-Protocol: token, <key>`、`language=ja`） |
| `src/stt/openaiChunked.ts` | OpenAI 互換の `/audio/transcriptions` に、無音で区切った数秒の WAV を送る方式（モデル名自由） |
| `src/llm/client.ts` | OpenAI 互換 LLM。`chat/completions` と `responses` のどちらかを設定で選ぶ。ストリーミング、タイムアウト、中断 |
| `src/transcript/store.ts` | 確定文と途中文の保持。直近 N 秒/N 字の切り出し（AI に送る分を有限にする） |
| `src/glasses/layout.ts` | 画面の区画とコンテナ定義 |
| `src/glasses/renderer.ts` | テキストを幅で折り返し・切り詰めて、更新頻度を絞ってグラスに送る |
| `src/glasses/input.ts` | ジェスチャーを「操作」に変換 |
| `src/ui/settings.ts` | スマホ側の設定画面（フォーム）と状態表示 |

## 5. グラスの画面

```
┌──────────────────────── 576 ────────────────────────┐
│ 字幕 (id 1, y=0, h=143 → 5行, 入力を受ける)          │
│ …確定文… / 途中文は末尾                              │
├──────────────────────────────────────────────────────┤
│ 状態 (id 3, y=145, h=31 → 1行)                       │
│ 「● 認識中」「⚠ 認識: 接続できません 長押しで再試行」 │
├──────────────────────────────────────────────────────┤
│ AI欄 (id 2, y=178, h=110 → 3行)                      │
│ 回答をストリームで流す / 待機中は操作のヒント          │
└──────────────────────────────────────────────────────┘
```

- 字幕は「最新が最後の行」。収まらない古い行は捨てる（スクロールさせない）
- 更新は最短 250ms 間隔に間引く（BLE が細いため）。途中文の細かい揺れは送らない
- **状態行は AI 欄と分ける**（Codex 指摘 #1-3）。AI の回答が流れていても、認識・マイク・権限の失敗は状態行に残る
- 状態行は `src/status.ts` の `pickStatus` で決める。出どころ（mic / stt / llm / settings）ごとに最新の状態を持ち、**重さ（error > warn > info）→ 出どころの優先度（mic > stt > settings > llm）** の順で1つ選ぶ。error はその出どころが回復を報告するまで消えない
- キーや URL の中身は状態行にも AI 欄にも出さない

### 再接続の上限（Codex 指摘 #1-2）

ブラウザの WebSocket はハンドシェイクの 401/400 をアプリに見せない（失敗はたいてい close 1006 になるだけ）。なので「401 なら諦める」は当てにしない。

- 接続に失敗したら 1s → 2s → 4s → 8s → 16s で再試行し、**5回失敗（または開始から60秒）で打ち切る**
- 打ち切ったら状態行に「⚠ 認識: 接続できません（キー・モデル・言語を確認）長押しで再試行」を出し続ける。自動では再試行しない
- 再開のきっかけは、長押し（マイク再開）か設定の保存か、アプリの復帰（resume）だけ。どれも予算を1回分リセットする
- 一度つながって `Results` を受け取れたら、失敗回数を0に戻す（通信の瞬断は普通に再接続する）
- チャンク方式の STT と LLM は自動再試行しない（費用のため）

## 6. 操作

| 操作 | 動き |
|---|---|
| 単押し | 直近の会話（既定 60 秒、最大 1,500 字）で AI に「回答案」を頼む。回答中なら中断 |
| 上 / 下スワイプ | AI に頼む内容を切り替え（回答案 → 要約 → 言い換え） |
| 長押し | マイクの一時停止 / 再開 |
| ダブル | 終了確認（`shutDownPageContainer(1)`） |

## 7. 設定（スマホ側の画面で入力）

| 項目 | 既定 | メモ |
|---|---|---|
| マイク | グラス | 電話のマイクにも切り替え可 |
| 音声認識 | Deepgram | `deepgram` / `openai-chunked` |
| 認識モデル | `nova-3` | 自由入力 |
| 認識言語 | `ja` | |
| 認識の接続先・キー | Deepgram の公式 / 空 | |
| LLM の接続先 | `https://api.openai.com/v1` | OpenAI 互換なら何でも |
| LLM の API 形式 | `chat` | `chat`（/chat/completions）か `responses`（/responses） |
| LLM のモデル名 | 空（必須） | **ここを自由に書けるのが本題** |
| LLM のキー | 空 | |
| 回答の最大トークン | 300 | 費用の上限にもなる |
| システム指示 | 日本語で短く答える旨 | 編集可 |

### キーと接続先の結びつけ（Codex 指摘 #1-1）

- キーを保存するとき、そのときの接続先の **origin**（`https://api.openai.com` など）を `keyOrigin` として一緒に保存する
- 送信時は `credentialFor(endpoint)` だけがキーを返す。今の `baseUrl` の origin が `keyOrigin` と違えば **キーを返さず「キーを入れ直してください」状態にする**
- 設定保存時 `applyEndpointEdit` は、接続先の origin が変わってキー欄が空なら、古いキーを**消す**（新しい接続先に持ち越さない）
- STT と LLM は別の型（`SttSettings` / `LlmSettings`）で、互いのキーを受け取れない。テストで「接続先だけ変えた」「STT と LLM の接続先を入れ替えた」場合を確認する

## 8. 費用の目安（2026-12 時点の公開価格）

- 字幕（Deepgram Nova-3 ストリーミング）: $0.0048/分 → 1時間で約 $0.29。新規アカウントに $200 分の無料クレジット
- AI（1回あたり 入力約2,000トークン・出力約200トークンとして）
  - gpt-6-luna（$0.10 / $0.50 per 1M）: 約 $0.0003
  - gpt-6.3-astra（$8 / $40 per 1M）: 約 $0.024
- 中継サーバー: なし → 0 円

## 9. 未決・要確認

1. グラスのフォントで日本語が実際に出るか（幅表にはある）→ 実機で確認
2. Deepgram Nova-3 の `language=ja` が通るか → 通らなければ `nova-2` か `openai-chunked` に切り替え
3. OpenAI API が WebView からの CORS を通すか → 通らなければ中継を足す
4. Developer Mode の QR 起動で whitelist が効くか（Private build では効く）
5. 画面ロック中も字幕を続けたいか（続かない可能性が高い。続かなければ復帰時に再接続だけする）
