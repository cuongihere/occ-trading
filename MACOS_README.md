# OCC cho macOS

Chọn arm64 cho Mac Apple Silicon (M1 trở lên), x64 cho Mac Intel.
Giải nén ZIP vào một thư mục riêng và mở START_MACOS.command.
Không cần cài Node.js. Giữ cửa sổ Terminal mở khi bot đang chạy.
Dùng Hệ thống → Khởi động lại hoặc Dừng app trong giao diện.

Dữ liệu nằm tại ~/Library/Application Support/OCC-Futures và được giữ khi thay thư mục chương trình.
API Binance và Square được lưu trong Keychain của tài khoản macOS.
Nhập lại API khi chuyển từ Windows vì dữ liệu DPAPI Windows không dùng được trên Mac.
AUTO không tự bật khi khởi động lại.

Bản portable chưa được Apple notarize. Nếu macOS chặn mở, kiểm tra nguồn tải rồi dùng
System Settings → Privacy & Security → Open Anyway cho tệp được tải từ kho dự án.
Không cần tắt Gatekeeper toàn hệ thống.
Bản này được kiểm thử trên macOS 15 cho từng kiến trúc.

Với Mac Intel High Sierra 10.13.6, chọn OCC_Intel_HighSierra_candidate, giải nén cả hai lớp ZIP và mở OCC.app. Bản này dùng Node 16 đã hết hỗ trợ. Kiểm thử đóng gói chạy trên macOS 15 Intel, chưa xác minh trên máy 10.13.6 thực tế.
Dừng phiên cũ trước khi mở bản mới. Nếu nút cũ không hoạt động, thoát tiến trình node của OCC trong Giám sát hoạt động sau khi bot xử lý xong lệnh. Giữ thư mục dữ liệu cũ.
Trong Settings từng mã, mục Vào thêm khi tiếp diễn OCC mặc định tắt. Xem README_VI.md để biết cách đặt lại SL và TP trên vị thế tổng.
