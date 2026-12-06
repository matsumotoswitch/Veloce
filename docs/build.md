# Veloce ビルド方法

Veloce は Tauri 1 + Rust + Vanilla JS で構成されています。ビルドは Windows 上で行います。

## 前提条件

- **Node.js**（npm を含む）
- **Rust**（rustup 経由。ツールチェーンは `x86_64-pc-windows-msvc`）
- **Microsoft C++ Build Tools**（MSVC と Windows SDK。Visual Studio の「C++ によるデスクトップ開発」ワークロードでも可）
- **Microsoft Edge WebView2 ランタイム**（Windows 10 / 11 では通常標準搭載）

開発者のビルド環境は Rust 1.94.1 です。Windows 8.1 での動作は実機確認に基づいています。

## セットアップ

```bash
git clone https://github.com/matsumotoswitch/Veloce.git
cd Veloce
npm install
```

## 開発モードでの起動

```bash
npm run tauri dev
```

フロントエンドの開発サーバー（Vite、http://localhost:1420）は自動で起動します。

## テスト

```bash
# フロントエンド（Vitest）
npm test

# Rust バックエンド
cd src-tauri
cargo test
```

## リリースビルド

```bash
npm run tauri build
```

ビルドが成功すると、`src-tauri/target/release/` 配下に実行ファイル（`veloce.exe`）が生成されます。

補足:

- `src-tauri/.cargo/config.toml` で `target-cpu=x86-64-v3` を指定しているため、生成されるバイナリは AVX2 世代以降の CPU が必要です。古い CPU 向けにビルドする場合はこの指定を外してください
- 同ファイルの `--remap-path-prefix` は開発者の環境固有の設定です。必要に応じて自分のパスに書き換えるか削除してください
- VS Code を使用している場合、`upx.exe` でバイナリを自動圧縮するビルドタスク（`.vscode/tasks.json`）が用意されています

## サードパーティライセンスの生成

```bash
npm run license
```

`cargo about` を使って `dist/RUST_LICENSES.html` を生成します（`cargo-about` のインストールが必要です）。
