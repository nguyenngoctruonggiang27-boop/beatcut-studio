# Hướng dẫn Deploy BeatCut Studio lên Hugging Face Spaces (24/7 Miễn phí)

Chạy BeatCut Studio trên Cloud giúp bạn mở từ iPhone / Android bất cứ lúc nào mà không cần bật máy tính ở nhà.

## 4 Bước triển khai siêu nhanh
1. **Tạo Space mới:** Vào [huggingface.co/new-space](https://huggingface.co/new-space), đặt tên (vd: `beatcut-studio`), chọn **SDK: Docker**, gói miễn phí **CPU Basic (16GB RAM, 2 vCPU)**, rồi bấm **Create Space**.
2. **Đẩy toàn bộ mã nguồn lên Space:** Tải lên (hoặc `git push`) toàn bộ thư mục dự án (bao gồm `Dockerfile`, `requirements.txt`, `server/`, `webui/`, `detector/`, `beat_engine/`, `assembler/`, `bootstrap/`, `core/`, `presets/`).
3. **Chờ Build (~3 phút):** Hugging Face tự động build Docker image (cài Python 3.11 + FFmpeg + thư viện) và mở cổng `7860` với biến `BEATCUT_MODE=cloud` tự ẩn các nút chỉ dành cho PC.
4. **Cài thành App trên điện thoại:** Mở link `https://<user>-beatcut-studio.hf.space` trên Safari (iPhone) hoặc Chrome (Android), bấm **Chia sẻ -> Thêm vào Màn hình chính** (hoặc nút **Cài ngay**) để dùng như ứng dụng gốc!
