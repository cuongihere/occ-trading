# OCC Pine v5 — tối ưu phần vẽ

Mã hoàn chỉnh: [OCC_R5_1_Visual_Optimized.pine](OCC_R5_1_Visual_Optimized.pine).

## Cách dùng

1. Mở file `.pine` bằng trình soạn thảo văn bản và sao chép toàn bộ nội dung.
2. Trong Pine Editor có quyền chỉnh sửa, dán vào bản sao của strategy rồi lưu và thêm lên chart.
3. Đặt lại các thông số đang dùng ở bản cũ. File giữ mặc định của source gửi kèm, không tự lấy cấu hình đã lưu trên chart: đặc biệt kiểm tra Fixed HTF, Exit Mode, SL và các TP. Ảnh tham chiếu đang dùng khung chart 15 phút, H4, SMMA 8 và Multi TP v5.
4. Đối chiếu tín hiệu và Strategy Tester với cùng mã, khung thời gian, dữ liệu và toàn bộ thông số của bản cũ.

Cập nhật repo hoặc app OCC không tự thay mã Pine đang lưu trong tài khoản TradingView.

## Vì sao bản cũ xử lý nặng?

Hai vòng `UPDATE HISTORY STYLE` của source gửi kèm chạy trên mỗi bar, duyệt toàn bộ line/label lịch sử và đặt lại màu, độ rộng, cỡ chữ dù chúng lấy từ input không đổi. Giới hạn mặc định 120 line và 120 label cho phép tối đa 600 lần gọi setter trên một bar. Đây là số thao tác suy ra từ code, không phải kết quả đo Pine Profiler.

`Number of Bars for Back Testing` trong source chỉ giới hạn điều kiện gửi lệnh; nó không ngăn toàn bộ MA và phần vẽ chạy trên các bar còn lại.

## Thay đổi

- Bỏ hai vòng định dạng lại toàn bộ lịch sử trên mỗi bar và các mảng loại đối tượng chỉ phục vụ hai vòng đó.
- Đặt màu chữ lịch sử một lần lúc archive, giữ đúng ENTRY/TP1/TP3 vàng và TP2/SL trắng. Màu nền, độ rộng và cỡ chữ vẫn được đặt lúc tạo.
- Chỉ cập nhật tọa độ/nội dung của hình vẽ lệnh hiện tại ở bar cuối, bar lịch sử đã xác nhận cuối cùng, khi có vị thế mới hoặc giá vốn đổi.
- Quá trình theo dõi kết quả, freeze, archive, tạo/xóa đối tượng và giới hạn lịch sử vẫn chạy theo thứ tự cũ.

## Phạm vi xác minh

Đã so sánh trực tiếp với source gửi kèm: input, toàn bộ hàm MA, request HTF, giao cắt, entry/exit, tính mức SL/TP, theo dõi kết quả, freeze và tạo đối tượng giữ nguyên nội dung. Đã review riêng trường hợp partial exit và đảo chiều cùng bar.

Chưa biên dịch hoặc đo thời gian chạy trong TradingView. Kiểm thử Node của app không phải kiểm thử Pine. Không cam kết hết timeout trên mọi mã, lượng lịch sử hoặc gói TradingView khi chưa chạy trên chart thực tế.

Đây là bản tối ưu hình vẽ. Hành vi HTF `lookahead_on`/`delayOffset` và cách phân loại nhãn kết quả dựa vào high/low của source vẫn giữ nguyên; không coi đây là bản thay đổi chiến lược hay sửa repaint.

## Khi chưa sửa được trong Pine Editor

- Có thể tắt **Visual → Show historical result only** trong cài đặt strategy để giảm phần lịch sử cần vẽ; các lệnh backtest vẫn dùng logic cũ.
- Banner **This script is read-only** và yêu cầu nâng gói trong ảnh là thông báo quyền chỉnh sửa riêng. File tối ưu không thay đổi quyền tài khoản; cần Pine Editor có quyền sửa để dán/lưu mã.

## Tài liệu TradingView

- [Giới hạn thời gian tính toán](https://www.tradingview.com/support/solutions/43000579793-i-see-calculation-takes-too-long-to-execute-error/).
- [Pine v5: giảm cập nhật hình vẽ không cần thiết](https://www.tradingview.com/pine-script-docs/v5/writing/profiling-and-optimization/#reducing-drawing-updates).
