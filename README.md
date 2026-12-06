# TikTok LIVE Voice Studio

Ứng dụng Node.js phục vụ giao diện Setup/Player và kết nối TikTok LIVE. Mặc định,
ứng dụng dùng TextReadTTS miễn phí để tạo giọng Việt; văn bản đọc được gửi tới
TextReadTTS, chia thành đoạn tối đa 16 ký tự theo giới hạn đã kiểm tra. Nếu dịch vụ
từ chối yêu cầu hoặc không truy cập được, Player chuyển sang giọng trình duyệt.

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
   - `TEXTREAD_TTS_SPEAKER`: `speaker1` (nữ) hoặc `speaker2` (nam, mặc định)
   - `TTS_PROVIDER=vieneu`: tùy chọn để dùng VieNeu self-host thay TextReadTTS
   - `TTS_ENDPOINT`: URL VieNeu OpenAI-compatible nếu dùng `TTS_PROVIDER=vieneu`
   - `PORT`: Railway cung cấp tự động
5. Railway tạo public domain cho service.
6. Kiểm tra `/api/health`, `/setup` và `/player`.

TextReadTTS có giới hạn độ dài mỗi request ở gói miễn phí và có thể thay đổi chính sách. Ứng dụng chia câu thành các đoạn ngắn, gửi tuần tự và dùng giọng trình duyệt nếu một đoạn lỗi. Nếu chọn `TTS_PROVIDER=vieneu`, `TTS_ENDPOINT` mặc định là `http://127.0.0.1:8000/v1/audio/speech`; hãy deploy VieNeu trên cùng mạng/private network và đặt endpoint phù hợp.
