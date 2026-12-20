# fishauto协议端

FishMeow 与 FishDroid 共用的 OneBot 协议脚本、接入适配器和共享守护。原项目名称为锚。为保留现有账号配置，内部路径、模块名和 anchor 协议标识继续兼容。

从主程序 6.3.0 开始，在维护页面点击「fishauto协议端更新」，无需 GitHub 令牌。更新前核对签名与平台，等待收竿后切换。重启账号实例后生效。protocol-v2 增加群图片缓存回退及按账号声明的跨群指令过滤。未列入清单的群聊不会因该功能开启图片转发。

common/anchor 为公共脚本，windows/anchor 和 android/anchor 为各平台覆盖文件。app 为相应平台的接入代码。更新包仅分发脚本和必要资源，不包含账号、凭据、客户端、原生库或 Node。随附的第三方声明保存在 licenses 和 vendor 目录。

发布者在已配置签名的本地开发环境运行 python build_components.py --local ../fish-local --out ../fish-local/dist/protocol-v2 --revision 2。每次递增 revision，发布对应的 component.json、component.sig 及两个平台的 ZIP。签名密钥始终保存在仓库以外。

## 许可和署名

本版本修改自岸（An）的锚 2.5.30。fishauto协议端是修改版，非原作者发布。原包根目录的 [Anchor Noncommercial License 1.0](LICENSE) 和[使用条款](USAGE.md)随附。保留原始署名，修改版沿用相同非商业许可。第三方声明中的通用版本历史随原件保留，licenses/LICENSE 是 SILK 的 MIT 许可，仅适用于相应第三方代码。
