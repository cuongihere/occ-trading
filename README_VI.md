# OCC Trading — Một màn hình quản lý BTC và nhiều coin Futures (Windows)

## Binance Square độc lập (12/12/2026)

- Mở tab **Binance Square**, lưu Square OpenAPI key riêng, nhập các mã (BTC, ETH, XAU, 1000PEPE...), lưu danh sách và bật **Tự đăng danh sách** một lần. Sau đó chỉnh danh sách và lưu; không cần thêm mã vào Trade hay bật AUTO Trade. Tín hiệu chỉ đến từ nến M15 công khai mới xác nhận. Không đăng lại lịch sử.
- Cài SL/TP tham khảo, giới hạn bài/ngày và bài/lần quét riêng trong tab. ALL là tùy chọn độc lập; tắt ALL nếu chỉ muốn đăng danh sách. Lịch sử bài đăng hiển thị kết quả, link và lỗi cần kiểm tra.
- Mọi bài tín hiệu có cảnh báo: Đây là tín hiệu theo phân tích kỹ thuật - không phải lời khuyên đầu tư - nhớ đặt SL chuẩn để tránh trường hợp giá SW liên tục.
- Bản này ngừng nối publisher với lệnh BTC thật; trạng thái BTC-on-fill cũ được tắt, không tự bật danh sách hoặc tự chuyển mã. Giữ `data/` để giữ khóa và lịch sử. Các mô tả BTC thật bên dưới là lịch sử tính năng trước thay đổi này.


## So sánh vào lệnh

Mở tab **So sánh vào lệnh** để đối chiếu hai cách vào cùng mã, cùng chiều trong cùng nến M15. Cột vào sớm dùng giá giao dịch Binance đầu tiên thỏa điều kiện OCC trong nến. Cột M15 dùng giá đóng của nến khi bộ OCC đang chạy xác nhận giao cắt. Mỗi chiều được ghi tối đa một lần trong một nến, kể cả khi giá cắt qua lại nhiều lần.

Lợi thế giá hiển thị bằng **%**: số dương nghĩa là vào sớm có giá tham chiếu tốt hơn (mua thấp hơn cho LONG, bán cao hơn cho SHORT), so với giá lúc M15 đóng. Chẳng hạn **+0,2162%** tương đương **+21,62 bp** ở giao diện cũ. Trung bình lợi thế giá và thời gian vào sớm chỉ tính trên các cặp được M15 xác nhận và quan sát đầy đủ, có cả hai giá. Đây là so sánh giá tham chiếu, chưa đo lãi/lỗ hay tính phí, trượt giá và khả năng khớp LIMIT.

Hai ô **được M15 xác nhận / không được M15 xác nhận** ghi rõ số mẫu trên tổng số tín hiệu sớm đã có kết luận. Ví dụ 7 được xác nhận và 9 không được xác nhận tương ứng **7/16 = 43,75%**, không phải tỷ lệ thắng giao dịch. Một tín hiệu không được xác nhận cũng không tự đồng nghĩa với một lệnh thua. Các dòng chỉ có giá M15, đang chờ đóng nến hoặc thiếu dữ liệu không nằm trong mẫu tính tỷ lệ này. Dòng thiếu dữ liệu vẫn bị loại khỏi so sánh giá dù có hiển thị hai giá.

Bảng chính đặt cạnh nhau **giá vào sớm tham chiếu** và **giá khi M15 đóng**, kèm lợi thế giá, thời gian sớm hơn và trạng thái xác nhận. Rê chuột lên một dòng để xem ngưỡng OCC. Mở phần **Cách đọc bảng** để xem ý nghĩa các trạng thái.

Server thu thập từ luồng giá công khai của các mã trong app, kể cả khi AUTO tắt hoặc bạn đang xem tab khác. Khi vừa khởi động hoặc kết nối lại giữa nến, app đợi nến đầy đủ kế tiếp để ghi lần vượt ngưỡng đầu tiên. Tab vẫn có thể ghi riêng tín hiệu M15. Mẫu bị gián đoạn được giữ riêng và loại khỏi thống kê so sánh. Lịch sử được lưu trong `data/entry-comparison.sqlite`; bộ lọc mặc định hiển thị 1 ngày. Tab chỉ đọc dữ liệu và không gửi lệnh.

## Theo dõi giá và nến 1 giây

Trên biểu đồ của mã đang xem, chọn **Khung nến → 1 giây** để theo dõi hai phút gần nhất. OCC ghép giá mở, cao, thấp và đóng của mỗi giây từ các giao dịch Binance gửi qua WebSocket, theo thời gian khớp trên sàn. Giây thiếu giao dịch được để trống. Sau khi mở lại server, lịch sử giây bắt đầu tích lũy từ các giao dịch mới nhận.

Ở **15 phút · OCC**, thân và râu của cây M15 đang chạy cũng cập nhật mỗi giây theo nến Binance. Vạch **Last** bám giá khớp mới nhất. Khi mất luồng giá, nhãn **Close** cho biết giá đóng gần nhất còn hiển thị. Tín hiệu OCC tiếp tục xác nhận lúc M15 đóng.

Trục giá lấy số chữ số thập phân từ bước giá của từng hợp đồng. Rê chuột hoặc chạm vào vùng nến để đọc giá, giờ Việt Nam và OHLC. Muốn đánh dấu một mức riêng, chọn **Vạch giá** rồi nhấn vào biểu đồ. Vạch được nhớ theo mã trong trình duyệt, hiện trên cả hai khung. Chọn **Xóa vạch** để bỏ.

Ô **Last** hiển thị giá khớp gần nhất của mã đã chọn. Ô **Mark** dùng luồng giá đánh dấu riêng của Binance. Cả hai cập nhật độc lập với việc đồng bộ tài khoản. Chọn **15 phút · OCC** để xem tín hiệu và các lệnh trên biểu đồ chiến lược. OCC vẫn xét tín hiệu khi nến M15 đóng.

## Tự đối soát lệnh trên Binance

Khi app đang chạy và đã kết nối Binance Futures, mỗi **15 phút** OCC kiểm tra từng mã đã kết nối, kể cả mã đang **AUTO OFF**. App cũng kiểm tra khi kết nối lại và khi phát hiện lỗi bảo vệ trong lúc xử lý lệnh. Lệnh đã khớp vẫn được đặt SL/TP ngay trong luồng vào lệnh. Mở **Nhật ký bot → Nhóm sự kiện → Đối soát tự động** để xem lý do và kết quả theo từng mã.

- Khi còn vị thế, OCC đối chiếu Order ID của lệnh vào, các lượt khớp, khối lượng còn lại và từng SL/TP trên Binance. App có thể bổ sung lệnh bảo vệ còn thiếu sau khi xác minh quyền quản lý. Nếu thiếu SL và giá hợp đồng hiện tại đã xuyên mức SL, app kiểm tra lại phần vị thế OCC còn lại để đóng bằng lệnh MARKET chỉ giảm vị thế. Nếu lần gửi trước mất phản hồi, app tra lại đúng mã lệnh đã ghi.
- TP3 nhận phần khối lượng còn lại sau khi phân bổ TP1 và TP2 theo bước khối lượng của mã. Khi TP3 là mục tiêu cuối và sàn xác nhận lệnh đã khớp nhưng vẫn còn phần vị thế OCC, app kiểm tra lại trước khi gửi một lệnh MARKET chỉ giảm vị thế. Khi TP3 thiếu, app kiểm tra giá hợp đồng hiện tại trước khi chốt. Một nến lịch sử chạm TP3 không chứng minh lệnh đã khớp.
- Khi Binance xác nhận vị thế đã về 0, app dọn các SL/TP còn treo có ID thuộc giao dịch và kiểm tra lại vị thế cùng danh sách lệnh. Nếu còn lệnh ngoài OCC hoặc dữ liệu giữa hai nguồn của Binance chưa khớp, nhật ký ghi rõ lý do để kiểm tra lại. Đối soát không bật AUTO cho mã đang OFF.

Lỗi lịch sử P&L `-4166` xuất hiện khi truy vấn vượt phạm vi Binance cho phép. App lấy mốc theo giờ sàn và chừa khoảng đệm cho thời gian gửi yêu cầu. Các lượt khớp đã lưu trong `data/` tiếp tục được tính vào P&L toàn thời gian.

## P&L OCC toàn thời gian

Ô **P&L OCC · Toàn thời gian** cộng lãi/lỗ đã thực hiện trên Binance của các lượt khớp thuộc lệnh OCC ở tất cả các mã, rồi trừ phí đã trả bằng USDT. Phí vào lệnh và phần đã chốt ở TP1/TP2 được tính ngay khi lượt khớp được đồng bộ. PnL chưa chốt có ô riêng. Tổng này chưa gồm funding. Dấu * cạnh số tiền cho biết có phí trả bằng tài sản khác chưa quy đổi sang USDT.

Giao dịch đã xác minh được lưu trong thư mục `data/` và vẫn tính khi đã quá 30 ngày hoặc khi xóa mã khỏi danh sách theo dõi. Giữ thư mục này khi cập nhật hoặc chuyển máy. Nếu lịch sử cục bộ bị mất, app chỉ có thể bổ sung các lượt khớp còn truy xuất và xác minh được từ Binance. Di chuột lên ô để xem số lượt khớp đã tính và thời điểm khớp gần nhất. Khi chưa có lượt khớp OCC xác minh được, app hiển thị **—**.

## Mã mới báo AUTO · CHỜ dù đã đối soát sạch

**FLAT, sạch lệnh** xác nhận mã không còn vị thế hay lệnh chờ. Bật AUTO còn cần chế độ ký quỹ, đòn bẩy, khối lượng và dữ liệu thị trường hợp lệ. Bản sửa tự đồng bộ **Isolated** và **đòn bẩy đã lưu của mã** khi bạn bật AUTO trên mã đã được Binance xác minh FLAT, sạch lệnh. App đọc lại cấu hình sàn sau mỗi thay đổi trước khi bật AUTO. Vị thế và lệnh đang có được xử lý theo luồng tiếp nhận bên dưới.

Thẻ cấu hình và Settings hiển thị riêng **App · Isolated · 5x** và cấu hình Binance thực tế, chẳng hạn **Binance · Cross · 20x**. Nếu vẫn chờ, app ghi đúng tên mã cùng điều kiện chưa đạt. Mất phản hồi khi đổi cấu hình sẽ được kiểm tra lại trên sàn; bấm **AUTO · CHỜ** để hủy yêu cầu. Khi đã **AUTO ON**, bot đợi tín hiệu OCC mới lúc M15 đóng, không vào lệnh ngay chỉ vì đã đối soát sạch.

## Bật AUTO khi trên Binance đã có vị thế hoặc lệnh chờ

Sau khi mở lại app, chọn **AUTO OFF** trên thẻ của mã cần quản lý và xác nhận. Nút này nhận cả vị thế mở tay và lệnh vào đang chờ của mã trên tài khoản USDⓈ-M One-way đã kết nối. App kiểm tra giá vốn, chiều và khối lượng thực tế. Với vị thế OCC cũ đã xác minh, app tiếp tục từ các TP đã khớp và mức SL đang quản lý. Với vị thế mới tiếp nhận, app dùng cấu hình của mã để đặt bảo vệ ngay. Nút hiện **AUTO · CHỜ** trong khi chờ dữ liệu Binance. Bấm lại để hủy yêu cầu đang chờ.

- App có thể giữ các SL/TP đang hoạt động nếu khớp kế hoạch. Khi cần thay SL, app xác minh lệnh bảo vệ thay thế trước khi dọn lệnh cũ thuộc giao dịch.
- Lệnh vào đang chờ tiếp tục nằm trên sàn. Khi lệnh khớp một phần hoặc khớp hết, app cập nhật bảo vệ theo khối lượng và giá vốn Binance xác nhận. Với lệnh đã nhận, app tiếp tục theo dõi sau khi khởi động lại dù AUTO đang OFF. Lệnh LIMIT do OCC đặt vẫn tuân theo thời hạn chờ đã cấu hình.
- Sau khi xác nhận vị thế đã đóng, app dọn các lệnh bảo vệ thuộc giao dịch. Công tắc **Đảo chiều OCC** của từng mã quyết định cách xử lý tín hiệu ngược. App chỉ xét lệnh vào mới khi nến M15 và dữ liệu thị trường đã đồng bộ.
- Giữ thư mục `data/` khi cập nhật. Thư mục này lưu hồ sơ giao dịch và mốc dời SL. Khi mất hồ sơ, app có thể nhận vị thế hiện tại theo giá vốn và khối lượng còn lại. Những lần chốt lời trước thời điểm nhận quản lý có thể không xác định được.

## Chốt lệnh bằng tay

Trong **Lệnh đang chạy**, chọn **Chốt TP1/TP2/TP3 MARKET** để đóng phần TP đang còn chờ, hoặc **Đóng toàn bộ** để đóng hết phần vị thế còn lại. Các nút dùng trạng thái vị thế và SL/TP đang đọc từ Binance, kể cả vị thế được khôi phục sau khi mở lại app. TP đã khớp hoặc không còn lệnh chờ sẽ không có nút chốt khả dụng.

Sau xác nhận, giao diện hiện tiến trình và kết quả ngay dưới các nút. Mỗi mã chỉ xử lý một yêu cầu chốt tay tại một thời điểm. Server kiểm tra lại đúng vị thế, mã lệnh và khối lượng trước khi gửi MARKET chỉ giảm vị thế; khi đóng hết, app xác minh FLAT rồi dọn SL/TP thuộc giao dịch. Nếu chưa xác nhận được kết quả, xem thông báo và đối soát trước khi thực hiện tiếp.

## Dời SL theo TP

Trong **Settings** của mã cần dùng, bật **Dời SL theo TP** rồi lưu trước khi bật AUTO. Tùy chọn mặc định tắt. Khi TP1 khớp đủ, bot dời SL của phần vị thế còn lại về giá vào thực tế, làm tròn theo bước giá của mã. Khi TP2 cũng khớp đủ, bot dời SL về giá kích hoạt TP1 ban đầu. LONG và SHORT áp dụng cùng quy tắc theo chiều tương ứng.

App kiểm tra trong chu kỳ giám sát vị thế (lịch chạy 15 giây) và tra lệnh thực thi trên Binance. Nếu TP1 và TP2 cùng khớp đủ giữa hai lượt, bot có thể đi thẳng đến mức TP1. Bot đặt SL thay thế trên sàn, xác minh lệnh đang hoạt động rồi mới hủy đúng SL cũ và kiểm tra kết quả. Khi sàn từ chối SL mới, xem lý do trong nhật ký bot và mức SL đang hoạt động. Sau khi vị thế đóng, bot xác nhận khối lượng bằng 0 và dọn các lệnh bảo vệ thuộc giao dịch OCC đó trước khi xét tín hiệu mới. Giữ thư mục `data/` khi cập nhật để app đối soát đúng các mã lệnh cũ.

## NEAR hiện AUTO OFF sau khi đã hủy lệnh XAU

Bạn có thể bật AUTO riêng cho NEARUSDT trong khi XAUUSDT đang đối soát. Việc nhận quản lý chỉ áp dụng cho mã bạn đã chọn. Khi có tín hiệu mở thêm vị thế, app vẫn kiểm tra tài khoản, ký quỹ và các lệnh OCC đang chờ xác nhận.

## Đảo chiều đã đóng vị thế nhưng còn SL/TP và khóa AUTO (02/12/2026)

- Sửa lỗi dừng ngay sau một lần đọc vị thế chưa cập nhật dù lệnh MARKET đóng đã báo `FILLED`. App đọc lại có giới hạn, yêu cầu hai lần liên tiếp dữ liệu vị thế và tài khoản cùng xác nhận bằng 0 rồi mới hủy SL/TP cũ và mở MARKET chiều ngược. Không có thời gian chờ cố định khi dữ liệu đã đồng nhất.
- Mỗi lần hủy kiểm chứng đúng mã, Algo ID, client ID, chiều và loại bảo vệ của checkpoint OCC. Nếu danh sách lệnh cập nhật chậm, chỉ đọc lại; không gửi lại MARKET đóng hoặc mở. Nếu mất phản hồi hủy, app tra đúng Algo và xác minh kết quả trước khi tiếp tục. Lệnh ngoài OCC giữ nguyên và vẫn chặn thực thi.
- **Khôi phục bản cũ đang kẹt như ảnh báo `Binance did not confirm BTCUSDT FLAT`:** giữ thư mục `data/`, mở bản mới, để AUTO của mã bị kẹt OFF rồi nhấn **Đối soát** có tên mã đang bị khóa. App tra lại đúng lệnh đóng, xác nhận vị thế đã hết, dọn SL/TP OCC còn sót và gỡ checkpoint. Kết nối lại cũng có thể hoàn tất bước dọn nếu toàn bộ bằng chứng hợp lệ. AUTO vẫn OFF; tín hiệu đảo chiều cũ không được phát lại.
- Khôi phục được cả trạng thái đảo chiều dở dang trong phiên và sau restart, kể cả khi đã hủy một phần SL/TP hoặc bị ngắt giữa hai lần ghi trạng thái cuối. BTC được đối soát sạch sẽ không còn chặn mã khác vì checkpoint cũ.
- Kiểm thử bằng Binance giả lập gồm BTC/XAU, phản hồi vị thế/tài khoản mâu thuẫn, mất ACK hủy, lệnh ngoại lai, vị thế xuất hiện giữa lúc dọn, lỗi ghi trạng thái và restart. Không đặt lệnh trên tài khoản thật để kiểm thử.

## Đối soát LIMIT đã đóng bởi SL hoặc thao tác ngoài app (01/12/2026)

- Sửa trường hợp LIMIT cũ đã khớp nhưng vị thế được đóng trên Binance trước khi app hoàn tất quản lý: nút **Đối soát** không còn luôn báo khối lượng vị thế khác lượng LIMIT đã khớp.
- Khi người dùng đối soát với AUTO OFF, app đọc lại đúng Order ID/client ID LIMIT đã kết thúc, rồi kiểm chứng hai lần liên tiếp rằng vị thế của mã đó bằng 0 trong cả dữ liệu vị thế và tài khoản, không còn lệnh thường hay lệnh điều kiện. Chỉ sau xác minh mới gỡ trạng thái LIMIT treo và khóa cũ; AUTO vẫn OFF.
- Nhánh này chỉ đọc Binance, không gửi Entry, đóng MARKET hay tạo/hủy SL/TP. Nếu còn lệnh điều kiện, dữ liệu chưa khớp hoặc có yêu cầu SL/TP/đóng lệnh chưa rõ kết quả, app giữ khóa và báo lý do. Không xóa lệnh thủ công để ép đối soát. Background polling vẫn giữ LIMIT khi dữ liệu vị thế cập nhật chậm.
- Toàn bộ thao tác Đối soát giữ chung một khóa xử lý, tránh bấm trùng, bật AUTO hoặc ngắt API giữa các bước. Giữ thư mục `data/` khi cập nhật, mở app mới, chọn đúng mã rồi nhấn **Đối soát**. Nếu Binance vẫn còn lệnh của vị thế đã đóng, kiểm tra và xử lý đúng lệnh đó trên sàn trước khi đối soát lại.

Kiểm thử bằng API giả lập gồm SL ngoài app đã đóng vị thế, khôi phục sau restart, dữ liệu trống/mâu thuẫn, vị thế mới xuất hiện giữa lúc kiểm tra và thao tác đồng thời. Chưa kiểm chứng trên tài khoản Binance thật.

## Sửa LIMIT đã khớp nhưng chưa được bảo vệ và kiểm tra đảo chiều (01/12/2026)

- Sửa lỗi `HALTED` dừng luôn việc theo dõi LIMIT đã được Binance nhận. Khóa giao dịch nay chặn Entry mới nhưng vẫn đối soát lệnh cũ: hủy phần còn chờ khi AUTO OFF/khóa, hoặc xác minh full fill rồi đặt STOP trước TP1/2/3.
- Nếu mất ACK Entry, chỉ tra lại đúng client ID đã ghi để tìm Order ID; không gửi Entry thứ hai. Các bước hủy LIMIT, đóng phần khớp một phần và đặt SL/TP có checkpoint trước khi gửi; kết quả chưa rõ không được gửi lại mù, kể cả sau restart.
- Sửa lỗi phase cũ trong checkpoint ghi đè phase hủy/đóng mới. LIMIT khớp một phần đã gửi MARKET reduceOnly chỉ được đọc lại đúng exit ID; không mở thêm lệnh hoặc gửi lần đóng thứ hai.
- Mã ngoài BTC có thể kết nối lại bằng kho khóa chung để đối soát sau restart. Phải kiểm chứng đúng signed Order ID, client ID, mã, chiều, giá và khối lượng; LIMIT mới còn gắn fingerprint khóa API. Peer không ghi/xóa kho khóa chung. AUTO không tự bật lại.
- Không báo vị thế đã đóng khi LIMIT còn khả năng khớp. Emergency close kiểm tra đúng mã, sở hữu Entry, trạng thái lệnh và STOP thực; thông báo XAU không còn ghi nhầm BTC. STOP hợp lệ đang hoạt động được giữ nguyên.
- Kiểm thử đảo chiều XAU bắt đầu từ vị thế đã có SL/TP: đóng reduceOnly → xác nhận FLAT → dọn đúng Algo OCC → MARKET chiều ngược → xác minh STOP rồi TP. Entry bình thường dùng LIMIT không làm đổi chế độ MARKET của bước đảo chiều.
- Các kiểm thử dùng service, transport ký request và coordinator thật với HTTP giả lập, gồm snapshot cập nhật chậm, mất ACK, restart, SL/TP lỗi và đảo chiều. Chưa kiểm chứng đặt lệnh trên tài khoản Production.

**Với vị thế đang mở mà SL/TP chưa xác minh:** kiểm tra và bảo vệ trực tiếp trên Binance trước khi cập nhật. Giữ nguyên thư mục `data/`. Sau khi mở bản mới, để AUTO OFF và dùng **Đối soát**; chỉ tiếp tục AUTO khi app xác minh đúng vị thế cùng các lệnh bảo vệ. Lệnh SL/TP bạn đặt thủ công không bị app tự xóa để ép khôi phục.

## Pine TradingView: giảm tải phần vẽ lịch sử (01/12/2026)

Bản Pine hoàn chỉnh và hướng dẫn: [pine/OCC_R5_1_Visual_Optimized.pine](pine/OCC_R5_1_Visual_Optimized.pine) · [Cách dùng và phạm vi xác minh](pine/README.md). Bỏ cập nhật lặp lại toàn bộ hình vẽ lịch sử trên mỗi nến; giữ nguyên phần tính tín hiệu và đặt lệnh của source Pine gửi kèm. Cần dán mã vào Pine Editor có quyền chỉnh sửa; cập nhật app không tự thay mã trên TradingView. Chưa kiểm chứng runtime trong TradingView.

## Sửa đồng hồ tín hiệu và lệnh chờ LIMIT (01/12/2026)

- Sửa lỗi tín hiệu mới bị báo **“Thời gian tín hiệu không hợp lệ”** hoặc quá 120 giây khi giờ máy lệch Binance. Tuổi tín hiệu nay dùng giờ Binance đã đồng bộ; thời gian chờ xử lý dùng đồng hồ đơn điệu để chỉnh giờ máy không làm tín hiệu cũ trở thành mới. Các chặn AUTO OFF, mất feed, sai mã và tín hiệu quá hạn vẫn áp dụng trước khi gửi lệnh.
- **LIMIT Pullback gửi lệnh LIMIT thật lên Binance ngay sau khi tín hiệu qua kiểm tra**, nhận Order ID rồi chờ khớp tại sàn. Không chờ giá chạm mới gửi MARKET. Hết thời gian chờ đã cấu hình, app hủy phần lệnh còn chờ; không tự đổi Entry chưa khớp thành MARKET.
- Hạn GTD dự phòng của LIMIT dùng cùng giờ Binance với chữ ký API; không còn lấy giờ máy để tính một hạn có thể bị sàn từ chối. Thời gian chờ cục bộ vẫn theo cấu hình từng mã. Đảo chiều vị thế đang mở vẫn theo luồng MARKET đã mô tả bên dưới.
- Khung LIMIT của từng mã hiện **Binance Order ID** để đối chiếu lệnh trên sàn. Nhật ký ghi độ lệch giữa giờ Binance và giờ máy. Chuỗi gửi thành công: `SIGNAL_DETECTED` → `LIMIT_SENDING` → `LIMIT_ACK` → `LIMIT_PENDING`; nếu tín hiệu bị chặn, xem lý do ở `SIGNAL_SKIPPED`.
- Không phát lại tín hiệu đã bỏ qua. Sau cập nhật, chờ feed sẵn sàng, bật AUTO cho mã cần chạy và theo dõi tín hiệu mới. Kiểm thử dùng API/WebSocket giả lập; chưa xác minh trên tài khoản Production.

## Tín hiệu WebSocket từng mã và sửa Entry TradFi (01/12/2026)

- BTC và các mã đã thêm đều theo dõi `kline_15m`, `aggTrade`, `markPrice` qua WebSocket đúng mã. Mã ngoài BTC không còn đợi vòng quét REST 30 giây. Nến M15 phải được Binance xác nhận đã đóng; giao cắt khi nến chưa đóng không phải tín hiệu của chế độ này.
- Feed và chỉ báo đồng bộ ngay khi mở app/thêm mã, kể cả AUTO OFF. Chỉ bật AUTO khi feed sẵn sàng. Không phát lại tín hiệu lịch sử, nến trong lúc mất kết nối hoặc tín hiệu xuất hiện trước khi bật AUTO.
- Sửa lỗi kiểm tra Entry chỉ nhận `PERPETUAL`, trong khi bước kết nối đã nhận `TRADIFI_PERPETUAL`. MARKET và LIMIT của mã TradFi nay dùng cùng kiểm tra One-way, ISOLATED, leverage, số dư, khối lượng và SL/TP như các mã còn lại.
- Tín hiệu mới xếp cùng hàng đợi với từng thao tác giám sát vị thế/hủy LIMIT, tránh mất tín hiệu chỉ vì monitor đang bận. Mỗi mã/nến/chiều chỉ xử lý một lần trong phiên. Trước gửi Entry kiểm tra lại AUTO, phiên bật AUTO, feed và tuổi tín hiệu; không gửi lại POST có kết quả chưa rõ.
- Settings từng mã: **MARKET** gửi khi tín hiệu đóng nến hợp lệ; **LIMIT Pullback** gửi lệnh chờ lên Binance để đợi giá hồi và có thể hết hạn mà không khớp. Cập nhật code không tự đổi chế độ đã lưu. MARKET không bảo đảm khớp đúng giá đóng nến/giá đang hiển thị.
- Mỗi thẻ mã hiện WebSocket sẵn sàng/chờ đồng bộ, tín hiệu live gần nhất và kết quả xử lý. Nhật ký ghi thời gian từ đóng nến đến nhận tín hiệu, thời gian chờ xử lý, Entry/ACK hoặc lý do bỏ qua. Các mũi tên L/S trên chart là lịch sử dựng lại với cửa sổ seed riêng; không thay thế nhật ký tín hiệu live.
- LIMIT từng mã được đối soát theo lịch 2,5 giây thay vì ghép vào vòng 15 giây. Đây vẫn là polling trạng thái lệnh; chưa tích hợp User Data Stream. Thời gian thực tế còn phụ thuộc lượt đang xử lý và phản hồi Binance. STOP/TP chỉ được xác nhận từ phản hồi sàn.
- Khởi động lại vẫn AUTO OFF; disconnect API không dừng feed thị trường công khai. Giữ thư mục `data/` khi cập nhật.

Kiểm tra: `node --test` với API/WebSocket giả lập, gồm TradFi MARKET/LIMIT, tín hiệu đến trong lúc monitor bận, chống trùng, reconnect, AUTO OFF trong lúc kiểm tra và SL trước TP. Chưa kiểm chứng end-to-end trên tài khoản Binance Production.

## Windows — gia cố đảo chiều OCC sau khi đã đóng vị thế (16/11/2026)

- Trước khi gửi MARKET reduceOnly đóng LONG/SHORT, AUTO phải có giá Binance trực tiếp còn hiệu lực, bộ ba TP BTC chia được, cấu hình One-way/ISOLATED/đòn bẩy đúng và tài sản dự kiến đủ ký quỹ chiều ngược. Nếu không đủ, **không đóng vị thế cũ**; STOP cũ vẫn hoạt động.
- Khi Binance xác nhận đã FLAT và dọn sạch SL/TP cũ, bot **không đòi cập nhật aggTrade lần hai** (giá có thể bất ngờ quá hạn khi đang đóng). Dùng giá đã kiểm tra để tính khối lượng, xác nhận tài khoản FLAT và thử **đọc lại** số dư khả dụng tối đa 6 lần nếu Binance đang chậm giải phóng ký quỹ. Không thử lại bất cứ POST đặt lệnh nào có kết quả chưa rõ.
- Khi đủ điều kiện, mở ngay MARKET chiều ngược, xác minh fill, đặt STOP close-all trước TP1/2/3. Bất kỳ POST/FILLED/STOP chưa chắc chắn đều khóa an toàn thay vì gửi trùng.
- Ghi SQLite và báo cáo lịch sử bị lỗi không được phép chặn thao tác đảo chiều hay việc đặt STOP. Trạng thái đảo chiều gần nhất được lưu tại `data/futures-last-reversal.json`, đồng thời hiển thị trong khung Bot: **ĐANG ĐÓNG → ĐÃ ĐÓNG → ĐANG MỞ → ĐẢO XONG**, hoặc **ĐẢO THẤT BẠI**.
- Đây là chuỗi nhiều API Binance, **không có lệnh đảo chiều nguyên tử**; không thể cam kết SHORT luôn khớp khi Binance từ chối lệnh, mạng lỗi, ký quỹ thiếu hay người dùng tắt AUTO giữa chừng. Khi xảy ra lỗi sau khi đã FLAT, bot khóa và báo rõ để kiểm tra; không tự đoán gửi lại.
- Test tự động gồm: giá aggTrade hết hạn sau khi đóng, Binance chậm cập nhật balance, SQLite lỗi khi ghi REVERSE/ENTRY, vốn không đủ trước khi đóng và Binance từ chối MARKET mở chiều ngược.

## Chart Windows: chuỗi lệnh thật và khung thông số (16/11/2026)

- Một chart OCC đang chọn: BTCUSDT hoặc coin USDT Perpetual bất kỳ đã thêm, có OCC Open/Close + giao cắt LONG/SHORT + fill Binance thực tế.
- Gom lệnh theo Group ID và Binance Order ID, vẽ nối ENTRY → SL/TP/CLOSE/REVERSE bằng giá và thời gian khớp thực.
- Nhãn ngay trên chart: LONG ENTRY, SL HIT, SHORT ENTRY, TP1/TP2/TP3, REVERSE CLOSE. Rê chuột hoặc click marker/nhãn để mở thông số tại khung CHI TIẾT LỆNH bên phải chart.
- Khung chính hiện giá khớp, khối lượng BTC, thời gian, Order ID, P&L nhóm (chưa funding), phí, mức OCC và các bước Entry/Exit. Click bước lệnh hoặc nút Đến vị trí lệnh để xem tại nến giao dịch.
- LONG dính SL rồi xuất hiện SHORT được ghi SAU SL → LỆNH MỚI. Đây chỉ là hai fill Binance theo thời gian, không mặc nhiên là đảo chiều tự động. REVERSE chỉ được gắn khi lệnh thoát thực tế có role REVERSE.
- Lệnh cũ thiếu liên kết Order ID với tín hiệu vẫn báo chưa xác minh; SL/TP đang mở chỉ vẽ từ Binance Algo đã xác minh.
- Không thay đổi logic thực thi lệnh và quản lý SL/TP. Giữ nguyên thư mục data khi cập nhật.


**Giao dịch Futures nhiều mã theo chung một OCC H4/M15**, không có Paper Trading trên bản phát hành. Mỗi coin có ký quỹ, leverage, LIMIT/MARKET, SL, TP1/2/3 và đảo chiều riêng. Biểu đồ và bảng vị thế ở một màn hình; đổi tab coin không ảnh hưởng các coin khác.

## Nâng cấp quản lý đa coin trên một màn hình (23/11/2026)

- Thanh chọn coin nằm ngay trên chart hiện tại: **BTCUSDT, ETHUSDT, SOLUSDT…**, nhấn **+ Coin** để thêm. Chỉ nhận hợp đồng Binance USD-M USDT Perpetual đang TRADING; tối đa 12 mã bổ sung nhằm kiểm soát rate limit.
- Mỗi lần chọn coin chỉ đổi biểu đồ OCC, lệnh Binance, lịch sử và các nút quản lý của coin đang chọn. Bảng vị thế ở dưới vẫn tổng hợp tất cả mã, không có tab AUTO đa mã riêng.
- Trong popup **Cài đặt mã**, chỉnh ký quỹ USDT, leverage 1–20x, LONG/SHORT, MARKET/LIMIT Pullback, SL%, TP1/2/3, tỷ lệ chốt, đảo chiều OCC. Có nút sao chép thông số BTC; nguồn tín hiệu SMMA8 H4/M15 hoàn toàn giống BTC cũ.
- **AUTO Trade** của coin đang chọn chỉ điều khiển mã đó; nút **DỪNG AUTO TẤT CẢ** chỉ ngừng AUTO, vẫn giữ các STOP/TP trên Binance. Các công tắc Binance Square là chức năng **đăng bài**, không liên quan nút AUTO Trade.
- Mỗi coin có checkpoint và nhật ký lệnh riêng. Khi Binance gửi ACK không rõ, lỗi mạng, thiếu STOP, sai leverage, không đủ lot/notional của TP hoặc có vị thế chưa xác minh: bot khóa, **không gửi lệnh trùng hoặc tự nhận quyền quản lý**. Chỉ tính PnL từng coin từ fill Binance đã xác minh; không trộn ETH với BTC.
- Một luồng xử lý Entry tuần tự kiểm tra lại ký quỹ Binance trước từng coin. Một coin chỉ có tối đa một vị thế bot; không tự mở chồng lệnh. Đảo chiều vẫn đóng reduceOnly → xác nhận FLAT → dọn SL/TP cũ → MARKET chiều ngược → STOP rồi TP.
- Sau khi khởi động lại, **tất cả AUTO đều OFF**. App tự quản lý tiếp từng vị thế OCC đã xác minh. Bật AUTO riêng cho mã khi muốn giao dịch tín hiệu tiếp theo.
- Dữ liệu BTC cũ vẫn giữ tại `data/futures-*` và `binance-live-stats.sqlite`. Các coin mới ghi `futures-SYMBOL-*`, `binance-SYMBOL-live-stats.sqlite` và `unified-symbols.json`; **không xóa thư mục `data/`** khi cập nhật.
- Binance Square gồm **BTC giao dịch thật** (chỉ Entry BTCUSDT FILLED đã bảo vệ SL/TP), **List 1** (mã nhập dấu phẩy), **List 2 ALL** (quét toàn bộ USD-M USDT Perpetual hợp lệ); ba nhóm có hạn mức đăng bài riêng. Scanner chỉ đọc nến Binance công khai và gắn nhãn tín hiệu chưa khớp.
- Khi nâng cấp từ bản đa mã cũ, các checkpoint `multi-*` không tự chuyển sang bộ máy mới. Trước khi sử dụng AUTO, tự kiểm tra tất cả vị thế và SL/TP cũ trực tiếp trên Binance; không dùng hai bản app cùng tài khoản.

## Chạy app

1. Tải artifact Windows x64 từ [GitHub Actions](https://github.com/cuongihere/occ-trading/actions/workflows/windows-portable.yml) sau khi build PASS.
2. Giải nén hai lớp ZIP, giữ lại toàn bộ thư mục `data/` cũ.
3. Nhấp đúp `START_WINDOWS.vbs` để chạy ẩn CMD. Khi server sẵn sàng, OCC mở trong trình duyệt mặc định của Windows. Nếu bạn đã chọn Cốc Cốc làm mặc định, dashboard sẽ mở trong Cốc Cốc. Bạn cũng có thể mở `http://127.0.0.1:8080/binance` ngay trong tab đang dùng.
4. Kết nối API Binance Futures; AUTO mặc định OFF. Chỉ bật khi nắm rõ
   cấu hình giao dịch, SL/TP và rủi ro.

### Cập nhật code và tắt app

- **Cập nhật code** — Chép các tệp code mới vào đúng thư mục OCC đang chạy, giữ thư mục `data/`, rồi chọn **Hệ thống → Khởi động lại server**. Tab OCC hiện tại tự tải lại khi server mới sẵn sàng. Từng mã bắt đầu với AUTO OFF. App tiếp tục quản lý vị thế OCC sau khi đối soát được với Binance.
- **Tắt hẳn** — Chọn **Hệ thống → Tắt app**, rồi xác nhận. App chờ thao tác đang xử lý kết thúc và dừng server. Tab OCC tự đóng nếu trình duyệt cho phép. Nếu thấy thông báo có thể đóng tab, bạn bấm dấu × của tab OCC. Khi server đã dừng, bot cũng dừng theo dõi tín hiệu và dời SL.
- **Chuyển từ bản tự mở Edge** — Chọn **Hệ thống → Tắt app**, thay `RUN_WINDOWS.ps1` trong thư mục OCC bằng tệp mới rồi mở lại `START_WINDOWS.vbs`. Thao tác này nạp trình khởi chạy mới. Nếu dùng bản cũ còn cửa sổ CMD, nhấn `Ctrl+C` ở cửa sổ đó để dừng trước khi cập nhật.

## Tự đăng Binance Square: BTC thật, List 1, ALL

- Vào [Square Creator Center](https://www.binance.com/square/creator-center/home) → tạo **Square OpenAPI key đăng bài**, KHÔNG phải API Futures.
- Trong **Cài đặt → Binance Square**, nhập key vào ô riêng, nhấn **Lưu khóa Square**. Khóa được mã hóa bằng Windows DPAPI và lưu trong `data/square-post.dpapi.json`; không nằm trong HTML hoặc localStorage.
- Trong **Cài đặt → Binance Square** có 3 công tắc riêng: BTC giao dịch thật, List 1 và List 2 ALL. Cả hai scanner mặc định **OFF**, cần khóa Square riêng và chấp thuận cảnh báo đăng bài công khai. Giao dịch Futures không tự bật khi bật đăng Square.
- Khi OCC đặt lệnh FUTURES mới: bot chờ **Binance xác nhận FILLED** và có **STOP close-all + 3 TP reduceOnly thực sự đang hoạt động**. Sau đó mới tạo PNG từ nến **BTCUSDT M15 Binance Futures** và các mức Entry/SL/TP1–3.
- **BTC thật:** Caption công khai chỉ có `$BTCUSDT PERPETUAL | LONG/SHORT`, `ENTRY`, `SL`, `TP1`, `TP2`, `TP3`. Có giới hạn số bài BTC/ngày độc lập (1–20).
- Ảnh không hiển thị: OCC, SMMA, tên/phương pháp giao cắt, chỉ báo/strategy,
  API key, ký quỹ, đòn bẩy, số dư, khối lượng BTC, ID lệnh hoặc P&L.
- Mỗi Entry Order ID có một bản ghi `data/square-publisher.json`; ảnh
  ở `data/square-publications/`. Nếu lỗi/timeout sau khi bắt đầu đăng,
  app chuyển `REVIEW_REQUIRED` và **KHÔNG tự gửi lại** để tránh bài trùng.
  Phải kiểm tra Square thủ công.
- Đăng Square độc lập với giao dịch: Square thất bại không được phép làm bot
  sửa, hủy hoặc lặp lại lệnh Binance.
- Chỉ phát bài với **lệnh mới sau khi chức năng Square đã bật**; không tự hồi tố lệnh cũ.

Xem ảnh PNG đã tạo gần nhất bằng **Xem ảnh chart** trong Cài đặt.
Kiểm tra tình trạng đăng qua ô trạng thái Square trong app.
Về API: Binance Square OpenAPI dùng `/image/presignedUrl`,
`/image/imageStatus` và `/content/add`; đăng ảnh tùy quyền tài khoản.


### List 1 và List 2 ALL: quét tín hiệu M15 và đăng bài

- **List 1**: nhập `ETH,SOL,BNB` hoặc `ETHUSDT,SOLUSDT,BNBUSDT` (cách nhau bằng dấu phẩy, tối đa 50 mã); chỉ chấp nhận Binance USD-M USDT Perpetual đang TRADING. BTCUSDT có nhóm riêng nên không nằm trong List 1.
- **List 2 ALL**: quét mọi Binance USD-M USDT Perpetual đang TRADING ngoài BTC và các coin đã thuộc List 1. List 1 được ưu tiên để tránh đăng trùng.
- Mỗi nhóm có **checkbox bật/tắt quét và đăng**, giới hạn **bài/lần quét 1–3**, **bài/ngày 1–20**, và thanh khoản 24 giờ tối thiểu có thể điều chỉnh. Hạn mức không dùng chung với nhóm BTC.
- Scanner tái sử dụng OCC SMMA8 H4/M15, chỉ phát hiện giao cắt mới khi nến M15 đóng, không phát lại tín hiệu cũ sau khi khởi động/mất dữ liệu, không gửi bất kỳ lệnh Futures nào.
- Bài scanner dùng giá đóng M15 và SL/TP **tham khảo**, ghi rõ **“Đây là tín hiệu theo phân tích kỹ thuật - không phải lời khuyên đầu tư - nhớ đặt SL chuẩn để tránh trường hợp giá SW liên tục.”** Không trình bày đây là vị thế hay lệnh thật.
- Để tránh spam, mức giới hạn ứng dụng không thay thế hạn chế đăng bài/ảnh hoặc chính sách tài khoản Binance Square. Sự cố/timeout có thể làm trạng thái đăng không rõ; không tự đăng lại cùng tín hiệu.

## Quy tắc an toàn

- **Nhóm BTC** chỉ đăng Entry BTCUSDT thật được Binance xác minh; **List 1/ALL** là bài phân tích công khai chưa khớp, không được trộn nguồn hoặc tự tạo lệnh.
- API Futures và API Square được lưu **riêng biệt**. Không chia sẻ API key.
- Binance Square có giới hạn bài/ảnh, chính sách nội dung và giới hạn theo khu vực.
- Futures Transport yêu cầu **một symbol được phê duyệt trên mỗi phiên thực thi**. Scanner chỉ gọi API thị trường công khai và tách hoàn toàn khỏi Futures Transport; không thêm coin vào danh sách Auto Trade.
- Không phát lại tín hiệu trong thời gian mất kết nối. AUTO OFF khi khởi động lại.
- Đảo chiều thực tế: kiểm tra trạng thái Binance, đóng reduceOnly MARKET,
  xác nhận FLAT, mở chiều ngược MARKET và đặt STOP trước các TP.
- Không xóa thư mục `data/` khi cập nhật.
- Nếu Square trả HTTP 504 hoặc mạng mất khi gửi, có thể bài đã đăng.
  Không nhấn đăng lại trước khi kiểm tra trang Square của mình.

Kiểm thử tự động/Windows build không thể thay thế kiểm chứng thực tế tài khoản.
Không chứa khóa Futures/Square mẫu hoặc thông tin cá nhân trong Git.


## Vào thêm theo tiếp diễn OCC (M15)

Trong Settings của từng mã, bật **Vào thêm khi tiếp diễn OCC**, nhập **Ký quỹ mỗi lần thêm (USDT)** và **Số lần thêm tối đa / vị thế**. Mặc định tắt, ký quỹ thêm 20 USDT, tối đa 2 lần (có thể đặt 1–10). Lưu trước khi bật AUTO và trước khi có vị thế. Mã mới thêm luôn tắt tiếp diễn, kể cả khi BTC đang bật.

Tín hiệu dùng nến M15 đã đóng và vùng giữa hai đường OCC của nến hoàn tất trước đó. Phải có một nến nằm hoàn toàn ngoài vùng theo hướng xu hướng, sau đó mới xét hồi chạm. SHORT cần nến giảm có râu trên chiếm ít nhất 25% biên nến, chạm vùng rồi đóng dưới vùng. LONG đối xứng. Hướng OCC phải vẫn cùng chiều, không có giao cắt đảo hướng. Không dùng nến lịch sử sau reconnect để vào thêm. Mỗi nhịp hồi chỉ xử lý một lần, muốn có nhịp mới giá phải rời vùng bằng một nến hoàn tất.

Chỉ thêm khi có vị thế OCC cùng chiều đã đối soát, AUTO ON, dữ liệu mới và đủ số dư. Lệnh thêm dùng MARKET, đòn bẩy hiện tại của mã; chế độ MARKET/LIMIT của lệnh OCC ban đầu không đổi. Sau khi Binance xác nhận lệnh thêm đã kết thúc (kể cả khớp một phần rồi hết hạn), app lấy entry trung bình và khối lượng tổng thực tế để tính lại SL và TP1–TP3. TP bắt đầu chu kỳ mới; phần lãi đã chốt vẫn giữ. SL có thể lùi so với SL đã đẩy trước lần thêm. Sau đó đẩy SL theo TP và khoảng đệm vẫn áp dụng bình thường.

App giữ SL phủ toàn bộ vị thế trong lúc chuyển đổi, xác minh SL thay thế trước khi dọn lệnh cũ và lưu hồ sơ khôi phục trước mỗi lần gửi. Nếu kết quả gửi chưa rõ, app khóa lệnh mới và đối soát theo ID, không tự gửi lại lệnh vào thêm. Mở lại app không tự bật AUTO. SL/TP, chốt manual và số lần thêm được quản lý theo vị thế tổng, không tách mỗi lần thêm thành vị thế riêng. Nhật ký có các sự kiện CONTINUATION để theo dõi.
