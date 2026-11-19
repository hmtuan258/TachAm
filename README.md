# Tách Âm

Ứng dụng desktop (Windows) tách **một** thành phần âm thanh từ video / audio:
**Lời nói**, **Nhạc nền** hoặc **ASMR / SFX**. Dùng lại nguyên pipeline tách âm của ClipForge
(Demucs DnR chạy bằng ONNX Runtime, STFT/iSTFT song song bằng `worker_threads`).

Máy dùng không cần cài Node, Python hay ffmpeg: ONNX Runtime (kèm DirectML) và ffmpeg nằm trong
gói cài đặt (~158 MB). Model Demucs DnR (~63 MB nén) **không** nằm trong bộ cài: lần chạy đầu, app
tải nó từ GitHub Release (hoặc cho chọn file model có sẵn trên máy), kiểm tra SHA-256 rồi lưu vào
`%APPDATA%TachAmmodels`. Mặc định chạy CPU; GPU (DirectML, mọi card DX12 — NVIDIA,
AMD, Intel) là tuỳ chọn và tự chuyển về CPU khi không dùng được.

## Dùng

1. Thả file vào cửa sổ (hoặc bấm để chọn).
2. Chọn thành phần, chế độ (Chuẩn / Nhanh), định dạng (WAV 16-bit / FLAC 24-bit / M4A AAC 256k).
3. **Tách**. Kết quả lưu cạnh file gốc (hoặc thư mục đã chọn) với tên `<file> - Lời nói.wav`…

Mỗi file chỉ phải tách một lần: Demucs cho ra cả 3 thành phần và giữ trong bộ nhớ đệm
(`%TEMP%\TachAmStemCache`, tối đa 7 ngày / 5 GB), nên đổi sang thành phần khác là xuất ngay.

Cả hai chế độ đều dùng Demucs DnR và cho đủ 3 thành phần. **Chuẩn** cho các đoạn 8,7 giây chồng
lên nhau 10% để chuyển mượt (như ClipForge); **Nhanh** chỉ chồng 2%, bớt khoảng 8% số đoạn, chất
lượng gần như Chuẩn. Mỗi chế độ có bộ nhớ đệm riêng.

## Cấu trúc

```
main.js, preload.js          Electron: cửa sổ, hộp thoại, chạy job trong worker thread
renderer/                    giao diện (HTML/CSS/JS thuần)
core/job.js                  tách (hoặc lấy cache) -> xuất thành phần đã chọn
core/job-worker.js           job trong worker_threads, huỷ được (kill ffmpeg + dừng giữa các đoạn)
core/threads.js              chia luồng theo số lõi CPU
core/components.js           thành phần -> engine / stem
core/model-store.js           tải / nhập model lần đầu, kiểm tra SHA-256 (link GitHub Release ở đây)
core/export.js, probe.js, run-command.js
core/stem-separation/        COPY từ ClipForge (đừng sửa tay, xem dưới)
cli.js                       chạy job từ dòng lệnh (test / benchmark)
models/                      model khi phát triển (không commit, không đóng gói)
resources/ffmpeg/            ffmpeg đóng gói vào app (không commit)
```

## Chia luồng

N = số luồng CPU logic.

| | Mạng ONNX (intra-op) | DSP pool (STFT/iSTFT) |
|---|---|---|
| CPU | ⌈N/2⌉ (≈ số lõi thật) | clamp(⌊N/3⌋, 1, 6); 0 khi N ≤ 2 |
| GPU | (chạy trên GPU) | min(4, N − 2) như ClipForge |

## Thời gian đo (2026-11-19, i7-10700 8 lõi / 16 luồng, máy rảnh)

Video 8:45 (`npm run bench`), chỉ tính phần tách, mỗi lần tách từ đầu:

| Cấu hình | Thời gian | × độ dài |
|---|---|---|
| CPU · Chuẩn (chồng 10%) | 2 phút 49 giây – 3 phút 12 giây | 0,32–0,37 |
| CPU · Nhanh (chồng 2%) | 2 phút 56 giây | 0,34 |
| GPU DirectML · Chuẩn | 24 giây | 0,046 |
| GPU DirectML · Nhanh | 22,6 giây | 0,043 |

Cùng một cấu hình, số đo dao động khoảng ±10% giữa các lần chạy (máy dùng chung). So sánh trực
tiếp liên tiếp trên đoạn 2 phút (CPU): chồng 10% 48,1 s, chồng 2% 44,6 s, chồng 0% 42,2 s. Chồng 0%
để lộ chỗ nối mỗi 8,7 s (bước nhảy biên độ gấp 2,4 lần, có chỗ 6 lần mức xung quanh); chồng 2%
chỉ 1,1 lần, gần như Chuẩn — nên Nhanh dùng 2%. Model Kim_Vocal_2 (Nhanh của ClipForge) đã bỏ:
trên CPU nó chậm hơn Demucs khoảng 2,3 lần.

Đoạn 2 phút trong bản đã đóng gói (CPU): 44,5 giây. Chia luồng trên đoạn 2 phút: ONNX 16 luồng
60 s, 12 luồng 53 s, 8 luồng 49 s — luồng ảo (hyper-thread) chỉ thêm tranh chấp.

## Phát triển

```powershell
npm install
npm run sync -- "F:\AntiGravity Project\V-Studio\V-Studio + Vault" --models   # code lõi + model từ ClipForge
npm run prepare:ffmpeg -- "C:\path\to\ffmpeg.exe"                             # ffmpeg đi kèm
npm start
npm test
node cli.js "video.mp4" --component music --format m4a
npm run bench -- "video.mp4"            # CPU/GPU x Chuẩn/Nhanh
npm run dist                            # dist/: bản cài đặt NSIS + bản portable (không kèm model)
npm run release:model                   # dist/release/demucs-dnr-v1.onnx.gz để đưa lên GitHub Release
```

### Đưa model lên GitHub Release

1. `npm run release:model`: nén model và ghi kích thước / SHA-256 vào `core/model-store.js`.
2. Tạo repo **công khai** `TachAm` trên GitHub, đúng owner ghi ở `GITHUB_OWNER` trong `core/model-store.js`.
3. Releases → Draft a new release → tag `model-v1` → kéo `dist/release/demucs-dnr-v1.onnx.gz` vào Assets → Publish.
4. App sẽ tải `https://github.com/<owner>/TachAm/releases/download/model-v1/demucs-dnr-v1.onnx.gz`.

Đổi model sau này: chạy lại `release:model`, đưa lên tag mới (`model-v2`) và sửa link trong
`core/model-store.js` — bản app cũ vẫn tải được model cũ.

`core/stem-separation/` là bản copy từ ClipForge `utils/stem-separation/`. Thay đổi riêng của
TachAm nằm trong `scripts/clipforge-patches.js`; `npm run sync` copy lại và áp lại các thay đổi
đó (báo lỗi nếu bên ClipForge đã đổi chỗ đó). `--check` chỉ kiểm tra có khớp không.

## Giấy phép thành phần đi kèm

- ffmpeg trong bản build này là bản **GPL** (BtbN). Nếu phát hành rộng rãi, nên thay bằng bản
  LGPL (`npm run prepare:ffmpeg -- <ffmpeg LGPL>`) hoặc kèm thông tin mã nguồn theo GPL.
- Kiểm tra điều khoản phân phối của model Demucs DnR trước khi phát hành công khai.
