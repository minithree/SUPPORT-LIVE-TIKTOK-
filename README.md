# TikTok LIVE Voice Studio

Ứng dụng Node.js phục vụ giao diện Setup/Player và kết nối TikTok LIVE.

## Chạy local

```bash
npm install
npm start
```

Mở:

- `/setup` để cấu hình
- `/player` để phát âm thanh

## Deploy Railway

1. Push repository lên GitHub.
2. Tạo Railway project và chọn **Deploy from GitHub repo**.
3. Railway sẽ đọc `Dockerfile` và `railway.json`.
4. Thêm biến môi trường nếu cần:
   - `TIKTOK_USERNAME`: username TikTok không có `@`
   - `TIKTOK_SIGN_API_KEY`: key ký API nếu Railway báo giới hạn kết nối
   - `WEBHOOK_SECRET`: bảo vệ endpoint `/webhook/donate`
   - `TTS_ENDPOINT`: URL VieNeu TTS OpenAI-compatible
   - `PORT`: Railway cung cấp tự động
5. Railway tạo public domain cho service.
6. Kiểm tra `/api/health`, `/setup` và `/player`.

`TTS_ENDPOINT` mặc định là `http://127.0.0.1:8000/v1/audio/speech`. Trong Railway không có VieNeu TTS tại địa chỉ đó; app sẽ tự dùng giọng đọc của trình duyệt. Để dùng VieNeu TTS local, deploy VieNeu TTS trên cùng mạng/private network và đặt `TTS_ENDPOINT` tới URL nội bộ tương ứng.
