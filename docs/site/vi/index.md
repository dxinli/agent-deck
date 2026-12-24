---
layout: home
title: agent-deck · Giao diện web và GUI cho Claude Code
titleTemplate: false
description: Giao diện web và GUI mã nguồn mở cho Claude Code. Chạy, theo dõi và điều khiển nhiều phiên Claude Code từ trình duyệt hoặc điện thoại. Chạy cục bộ, không đám mây, không telemetry.

hero:
  name: agent-deck
  text: Claude Code trong trình duyệt của bạn
  tagline: Chạy, theo dõi và điều khiển nhiều phiên Claude Code từ trình duyệt hoặc điện thoại. Mọi thứ chạy trên máy của bạn.
  actions:
    - theme: brand
      text: Cài đặt trong 30 giây
      link: /vi/guide/install
    - theme: alt
      text: Tham quan nhanh
      link: /vi/guide/tour
    - theme: alt
      text: GitHub
      link: https://github.com/dxinli/agent-deck

features:
  - title: Nhiều phiên, một màn hình
    details: Các phiên nằm trong tab, nhóm theo dự án. Chúng vẫn chạy khi bạn đóng trình duyệt.
  - title: Cùng quy tắc với Claude Code
    details: Cùng yêu cầu quyền, chế độ, model, lệnh slash, skill và /rewind.
  - title: Trả lời từ mọi nơi
    details: Trang Focus và thông báo đẩy cho thấy việc nào cần bạn, trên mọi dự án.
  - title: Một IDE nhỏ xung quanh
    details: Cây tệp và trình soạn thảo, diff, đồ thị git và terminal thật nằm cạnh khung chat.
  - title: Cả trên điện thoại
    details: Mở qua Tailscale và cài như một ứng dụng trên Android hoặc iOS.
  - title: Riêng tư
    details: Không đám mây, không relay, không telemetry. Mã và cuộc trò chuyện của bạn nằm trên máy bạn.
---

## Cài đặt trong 30 giây {#30-second-install}

Bạn cần Node.js 22+ và Claude Code đã đăng nhập (`claude login`).

1. Cài và khởi động:
   ```sh
   npm install -g agent-deck
   agent-deck
   ```
2. Lệnh in ra một liên kết và mã QR. Mở liên kết.
3. Thêm trình khởi chạy: **Cài đặt › Trình khởi chạy › Lối tắt khởi chạy** đưa Agent Deck vào menu Start (Windows), Applications (macOS) hoặc menu ứng dụng (Linux). Lần sau mở từ đó, không cần terminal.

Chỉ muốn thử? `npx agent-deck` chạy mà không cần cài. [Chi tiết hơn](/vi/guide/install).

Hoặc để AI assistant cài giúp. Dán câu này vào Claude Code:

```text
Install agent-deck by following https://claudecodeui.cuonghuunguyen.app/install.md
```

<img class="only-light" src="/screenshots/workspace-light.png" alt="agent-deck: dự án và phiên ở bên trái, một phiên ở giữa, bảng thay đổi ở bên phải">
<img class="only-dark" src="/screenshots/workspace-dark.png" alt="agent-deck ở chế độ tối">

::: info Không chính thức
agent-deck là dự án cộng đồng. Dự án không do Anthropic tạo ra và không liên kết với Anthropic.
:::
