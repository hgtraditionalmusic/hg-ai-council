# HG Hội Đồng AI

Một ứng dụng cho Windows và Mac để ra lệnh cho Claude, Codex, Antigravity, Hermes, ChatGPT và Gemini.

- **Ra lệnh riêng:** chọn một AI, chỉ AI đó trả lời.
- **Làm việc chung:** bật công tắc, ChatGPT và Gemini bàn, chốt một phương án. Claude, Codex, Antigravity nghiệm thu, chia nhau làm, rồi một AI kiểm tra kết quả.
- **Xem trang web thật:** nhắc tới một trang web thì ứng dụng tự mở, chụp ở khổ máy tính và điện thoại, rồi đưa cho cả nhóm cùng xem.
- **Gửi tiếp khi đang chạy:** yêu cầu mới vào hàng chờ và tự chạy khi tới lượt. Kèm được ảnh, video và tệp.
- **Nói để nhập:** bấm micro rồi nói tiếng Việt hoặc tiếng Anh. Tiếng nói được chép ngay trên máy.
- **Từ xa:** ra lệnh từ điện thoại qua trình duyệt hoặc Telegram, máy tính ở nhà làm việc.

## Video giới thiệu

| Tiếng Việt, 1 phút 17 giây | English, 1 min 19 s |
|---|---|
| [![Xem video tiếng Việt](docs/video/hg-hoi-dong-ai-vi.jpg)](docs/video/hg-hoi-dong-ai-vi.mp4) | [![Watch in English](docs/video/hg-hoi-dong-ai-en.jpg)](docs/video/hg-hoi-dong-ai-en.mp4) |

Video quay giao diện thật với câu trả lời mẫu, thời gian chờ AI đã rút ngắn.

## Tải về

Vào trang [Releases](https://github.com/hgtraditionalmusic/hg-ai-council/releases) và chọn tệp `.exe` cho Windows hoặc `.dmg` cho Mac (`arm64` cho máy chip Apple, `x64` cho máy Intel). Mỗi người dùng tài khoản AI của chính mình.

Từ bản 0.4.0, ứng dụng tự tìm bản mới, tự tải và tự cài lúc không có AI nào làm việc và bạn không dùng cửa sổ, rồi tự mở lại. Muốn cài ngay thì bấm **Cập nhật ngay** khi có báo. Có thể tắt trong **Cài đặt**. Trên Mac, ứng dụng phải nằm trong thư mục Applications. Bản 0.3.0 trở về trước chưa có phần này, cần cài tay lần cuối.

Được dùng miễn phí, không được sửa đổi hay phân phối lại. Xem [giấy phép](LICENSE.md). Bản cài có khoá chống sửa: phần mã bên trong bị thay đổi thì ứng dụng không mở.

## Ứng dụng kết nối bằng cách nào

Ứng dụng chạy các công cụ dòng lệnh chính thức đã cài trên máy, bằng tài khoản đã đăng nhập sẵn. Trừ khoá API Gemini do bạn tự dán vào, được mã hoá trên máy, ứng dụng không đọc và không giữ mật khẩu hay token của AI nào, và tự bỏ các khoá API trả phí khỏi môi trường để không phát sinh tiền theo API.

| AI | Công cụ | Vai trò | Lượt dùng |
|---|---|---|---|
| Claude | `claude` | Nghiệm thu và làm việc | Gói Claude |
| Codex | `codex` | Nghiệm thu và làm việc | Gói ChatGPT |
| Antigravity | `agy` | Nghiệm thu và làm việc | Tài khoản Google |
| Hermes | `hermes` | Nghiệm thu và làm việc | Model cài trên máy |
| ChatGPT | `codex` ở mức chỉ đọc | Bàn và tư vấn | Chung với Codex |
| Gemini | Khoá API Gemini, hoặc `agy` ở mức chỉ đọc | Bàn và tư vấn | Có khoá thì riêng, không có thì chung với Antigravity |

Các đoạn chat trên web ChatGPT hay Gemini không hiện ở đây, vì hai hãng không mở cổng cho việc đó. Google đã ngừng Gemini CLI cho tài khoản cá nhân từ 18/06/2026, nên Gemini đi qua Antigravity, hoặc đi bằng khoá API lấy miễn phí ở [Google AI Studio](https://aistudio.google.com/apikey) rồi dán vào **Cài đặt**. Có khoá thì yêu cầu và trích tệp trong thư mục đang mở được gửi thẳng tới Google. Ở bậc miễn phí, Google được dùng nội dung đó để cải thiện sản phẩm và các model mới không được tìm web. Khoá có gắn thanh toán thì Google tính tiền.

## Bắt đầu

1. Cài các công cụ muốn dùng và đăng nhập mỗi công cụ một lần: `claude`, `codex login`, `agy`, `hermes setup`.
2. Mở ứng dụng, vào **Cài đặt và kết nối**, bấm **Kiểm tra tất cả**. Ứng dụng gọi thử từng AI bằng một câu thật.
3. Chọn thư mục làm việc, chọn AI, gõ việc cần làm.

## Làm việc chung diễn ra thế nào

**Tầng bàn: ChatGPT và Gemini**

1. **Đề xuất:** mỗi AI nghĩ độc lập. Ở mức Chuyên sâu, hai AI còn phản biện phương án của nhau.
2. **Phương án chung:** ChatGPT hợp nhất và chia việc, Gemini xét lại. Gemini chưa đồng ý thì sửa một lần.

**Tầng làm: Claude, Codex, Antigravity**

3. **Nghiệm thu phương án:** mỗi AI xét một lần. Đa số bác bỏ thì trả về tầng bàn sửa một lần rồi nghiệm thu lại.
4. **Chia nhau làm:** việc đụng cùng tệp thì làm lần lượt.
5. **Kiểm tra:** AI làm ít việc nhất đối chiếu với tệp thật, sai thì trả về sửa một lần.

Tới hết bước 3 chỉ được đọc. Trước bước 1, ứng dụng gom danh sách tệp trong thư mục và mở các trang web được nhắc tới (tối đa 6 trang, nhóm được xin xem thêm 6 trang cùng website), để mọi AI dựa trên cùng một dữ liệu. Ý phản đối còn lại và lời nhắc được giao kèm cho người làm.

Sửa rồi mà đa số vẫn bác bỏ thì ứng dụng dừng lại chờ duyệt. Ở mức Toàn quyền, chỉ cần một AI còn phản đối là chờ duyệt. Câu hỏi không cần làm gì trên máy thì ChatGPT và Gemini trả lời luôn, không tốn lượt nghiệm thu.

Một trong hai AI bàn hết lượt thì AI kia bàn tiếp. Cả hai hết lượt thì những AI đã chọn mà còn lượt làm luôn. AI đang làm hết lượt thì AI khác nhận việc. ChatGPT ăn chung lượt với Codex, Gemini ăn chung lượt với Antigravity (trừ khi có khoá API riêng), nên một bên hết là ứng dụng cho cả hai nghỉ tới giờ có lượt lại. Hermes không tự vào thay, muốn vậy thì bật trong Cài đặt. Muốn đổi thành phần thì bấm chọn tên AI dưới công tắc **Làm việc chung**.

## Bàn trên web, không tốn token của ứng dụng

Bấm **Bàn trên web**, ghi yêu cầu, rồi bấm mở Gemini hoặc ChatGPT: câu hỏi được chép sẵn, bạn dán vào web, bật nghiên cứu chuyên sâu và gửi. Có kết quả thì dán về ứng dụng. Muốn hai bên bàn với nhau thì bấm nhờ AI kia xét lại rồi dán bản cuối. Bấm **Giao nhóm làm** là nhóm bỏ qua vòng bàn, nghiệm thu một lượt rồi làm.

Phần dán đi dán lại phải làm tay, vì Google và OpenAI không mở cổng cho ứng dụng khác điều khiển nghiên cứu chuyên sâu của gói web. Cổng API của Gemini có nghiên cứu chuyên sâu nhưng tính tiền riêng theo lượt.

## Mức suy nghĩ và token

Chọn ngay cạnh công tắc **Làm việc chung**. Trên Telegram, nhắn `/thuong` hoặc `/sau`.

| Mức | Model | Số lượt cho một việc chung, năm AI, một việc cần làm |
|---|---|---|
| Bình thường (mặc định) | Model nhẹ để hỏi đáp, nghiệm thu và kiểm tra. Model tầm trung để bàn và làm | 9 |
| Chuyên sâu | Model mặc định của từng AI | 11 |

Đó là khi không phải sửa lần nào. Câu hỏi không cần làm gì trên máy thì chỉ tốn 4 lượt ở mức Bình thường. Dưới mỗi kết quả có số lượt đã gọi và số token. AI nào được ghi model riêng trong **Cài đặt** thì luôn dùng model đó.

## Quyền và an toàn

| Mức | Ý nghĩa |
|---|---|
| Chỉ đọc | AI chỉ đọc và trả lời |
| Sửa trong thư mục (mặc định) | AI làm việc theo sandbox của từng công cụ, có mạng để cài gói và gọi trang web |
| Toàn quyền | AI chạy mọi lệnh. Chỉ bật được trên máy tính, và lệnh từ điện thoại không bao giờ dùng mức này |

- Riêng Hermes không có sandbox theo thư mục. Ở mức giữa, Hermes chỉ có cơ chế hỏi duyệt lệnh nguy hiểm của chính nó.
- Sau mỗi việc chung, ứng dụng hiện đúng các tệp đã đổi và có nút **Hoàn tác thay đổi**. Tệp được sửa tiếp sau đó được giữ nguyên. Cần có `git`. Không hoàn tác được tệp bị `.gitignore` bỏ qua, tệp bí mật như `.env`, và thư mục quá 400 MB hoặc 20.000 tệp.
- Hoàn tác không áp dụng cho lệnh riêng từng AI.

## Sửa và công khai website

Nối được nhiều website. Mở **Cài đặt**, chọn **Nối website**, nhập địa chỉ rồi bấm **Nối qua WordPress**. Trình duyệt mở trang WordPress của bạn, bấm Chấp thuận là xong, và nhóm sửa được chữ trên trang và bài viết. Website chặn trang chấp thuận thì ứng dụng mở trang Hồ sơ để bạn tự tạo mật khẩu ứng dụng và dán vào. Trang dựng bằng Elementor có thể không đổi theo.

Muốn nhóm sửa cả giao diện, menu và mã nguồn thì điền thêm tài khoản FTP của hosting. Nên tạo riêng một tài khoản FTP chỉ mở thư mục website.

Từ đó, khi yêu cầu nhắc tới địa chỉ hoặc tên website, ứng dụng tải bản mới nhất vào thư mục `web-<tên miền>`. Nhóm sửa ở đó, rồi thẻ kết quả có nút **Công khai lên web**. Phiên **Toàn quyền** tự công khai khi nhóm đã thống nhất và bước kiểm tra đạt, tắt được cho từng website trong Cài đặt.

- **Trước khi đưa lên:** so với bản đang chạy và sao lưu về máy. Có người sửa web trong lúc đó thì dừng lại, không ghi đè.
- **Sau khi đưa lên:** mở lại trang chủ và vài trang chính. Trang báo lỗi, mất nội dung hoặc bị đứng thì tự trả lại bản cũ. Nút **Trả web về bản trước** dùng được về sau.
- **Mật khẩu** được hệ điều hành mã hoá, chỉ ứng dụng dùng, không gửi cho AI. Đường truyền FTP bắt buộc mã hoá.
- **Không đụng tới** `wp-config.php`, `.htaccess`, tệp khoá, lõi WordPress, và không xoá gì trên web. Mã nguồn tải về được gửi cho AI đọc, nên đừng ghi thẳng mật khẩu hay khoá API trong mã giao diện và plugin.
- **Chưa làm được:** xoá bộ nhớ đệm của máy chủ, và sửa trang dựng bằng Elementor. Kiểm tra tự động chỉ bắt được lỗi nặng, nên vẫn cần tự xem lại giao diện.

## Hàng chờ, tệp đính kèm và giọng nói

- **Hàng chờ:** đang chạy vẫn gửi tiếp được. Bấm Dừng, gặp lỗi hoặc có phương án chờ duyệt thì hàng chờ đứng yên, không tự tốn thêm lượt.
- **Tệp đính kèm:** kéo thả, dán hoặc bấm nút kẹp giấy, tối đa 2 GB mỗi tệp. Video được tách thành tối đa 12 khung hình và phần lời nói, vì phần lớn AI chỉ xem được ảnh. Hermes không xem được ảnh. Xoá phiên thì tệp đính kèm bị xoá theo.
- **Giọng nói:** lần đầu cần tải khoảng 600 MB, chiếm 1 GB ổ đĩa. Dùng Whisper large-v3-turbo chạy bằng CPU. Tên riêng và chỗ ồn có thể sai, nên lời chép hiện trong ô nhập để sửa trước khi gửi. Trên điện thoại, dùng nút micro của bàn phím.

## Điều khiển từ điện thoại

Mặc định tắt. Bật trong **Cài đặt**, rồi quét mã QR. Mã dùng một lần và hết hạn sau 5 phút. Gỡ thiết bị bất cứ lúc nào.

- **Ở mọi nơi:** cài [Tailscale](https://tailscale.com/download) trên máy tính và điện thoại, cùng một tài khoản. Đường truyền được mã hoá.
- **Trong nhà:** dùng chung Wi-Fi. Đường truyền không mã hoá, chỉ dùng với mạng tin cậy. Windows có thể hỏi cho phép qua tường lửa.
- **Telegram:** tạo bot với @BotFather, dán token, rồi quét mã QR và bấm Start. Nhắn `/chung` để giao cho cả nhóm, `/duyet` để duyệt phương án hoặc đưa bản sửa lên web. Nội dung đi qua máy chủ Telegram.

Máy tính phải bật và ứng dụng phải đang chạy. Đóng cửa sổ thì ứng dụng thu xuống khay.

## Phát triển

```sh
npm install
npm start          # mở ứng dụng
npm run serve      # chạy không cửa sổ, mở bằng trình duyệt
npm test           # kiểm thử với CLI giả, không tốn lượt AI
npm run dist:win   # đóng gói Windows
npm run dist:mac   # đóng gói Mac, phải chạy trên máy Mac
```

| Tệp | Việc |
|---|---|
| `src/core/agents.js` | Mô tả từng AI: tham số và cách đọc kết quả. Thêm AI mới ở đây |
| `src/core/runner.js` | Chạy một lượt, dừng, phân loại lỗi |
| `src/core/council.js` | Quy trình làm việc chung |
| `src/core/app.js` | Phiên, khoá thư mục, ghép các phần |
| `src/core/material.js`, `files.js` | Trang web, thư mục và tệp đính kèm đưa cho AI |
| `src/core/speech.js` | Nhận giọng nói trên máy |
| `src/core/snapshot.js` | So sánh và hoàn tác tệp |
| `src/core/server.js`, `telegram.js` | Giao diện, ghép đôi điện thoại, Telegram |
| `src/core/update.js`, `src/main/install.js` | Tự tải, đối chiếu và cài bản mới |
| `src/main/` | Vỏ Electron, chụp trang web, tách video |

Bản cài chưa ký số nên Windows SmartScreen và Gatekeeper của Mac sẽ cảnh báo ở lần mở đầu.
