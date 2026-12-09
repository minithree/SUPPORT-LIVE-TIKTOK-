FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev

RUN mkdir -p tts_local && \
    curl -fsSL -L "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz" | tar -xz -C tts_local && \
    curl -fsSL -L "https://huggingface.co/rhasspy/piper-voices/resolve/main/vi/vi_VN/25hours_single/low/vi_VN-25hours_single-low.onnx" -o tts_local/vi_VN-25hours_single-low.onnx && \
    curl -fsSL -L "https://huggingface.co/rhasspy/piper-voices/resolve/main/vi/vi_VN/25hours_single/low/vi_VN-25hours_single-low.onnx.json" -o tts_local/vi_VN-25hours_single-low.onnx.json && \
    curl -fsSL -L "https://huggingface.co/rhasspy/piper-voices/resolve/main/vi/vi_VN/vivos/x_low/vi_VN-vivos-x_low.onnx" -o tts_local/vi_VN-vivos-x_low.onnx && \
    curl -fsSL -L "https://huggingface.co/rhasspy/piper-voices/resolve/main/vi/vi_VN/vivos/x_low/vi_VN-vivos-x_low.onnx.json" -o tts_local/vi_VN-vivos-x_low.onnx.json

COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY gifts_vi.json ./

EXPOSE 3667

CMD ["node", "server.js"]

