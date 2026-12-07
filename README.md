# TikTok LIVE Voice Studio

Ứng dụng Node.js phục vụ giao diện Setup/Player và kết nối TikTok LIVE. Mặc định,
ứng dụng dùng TextReadTTS miễn phí để tạo giọng Việt; văn bản đọc được gửi tới
TextReadTTS, chia thành đoạn tối đa 16 ký tự theo giới hạn đã kiểm tra. Provider mới
`openai` dùng endpoint OpenAI-compatible, và chuỗi dự phòng là
OpenAI-compatible → TextReadTTS → Web Speech API.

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
   - `TTS_PROVIDER`: `textread` (mặc định) hoặc `openai`
   - `TTS_ENDPOINT`: endpoint OpenAI-compatible POST `/v1/audio/speech`
   - `TTS_API_KEY`: API key gửi qua `Authorization: Bearer <key>`
   - `TTS_VOICE`: ví dụ `vi-VN-HoaiMyNeural`
   - `TTS_SPEED`: tốc độ đọc, ví dụ `1.0`
   - `TTS_TIMEOUT_MS`: timeout mặc định `5000`
   - `MAX_COMMENT_LENGTH`: giới hạn ký tự comment, mặc định `240`
   - `LIVE_REMINDER_ENABLED`: bật/tắt nhắc tương tác LIVE, mặc định `true`
   - `LIVE_REMINDER_INTERVAL_MIN`: chu kỳ nhắc live, mặc định `10` phút
   - `LIVE_REMINDER_TEXT`: nội dung nhắc thả tim, chia sẻ và follow
   - `PORT`: Railway cung cấp tự động
5. Railway tạo public domain cho service.
6. Kiểm tra `/api/health`, `/setup` và `/player`.

TextReadTTS có giới hạn độ dài mỗi request ở gói miễn phí và có thể thay đổi chính sách.
Ứng dụng giữ giới hạn 16 ký tự cho provider này. Với provider `openai`, câu được chia theo
dấu câu hoặc khoảng 200-300 ký tự để phát âm thanh sớm hơn. Nếu endpoint riêng lỗi,
ứng dụng thử TextReadTTS rồi mới chuyển sang giọng trình duyệt.
