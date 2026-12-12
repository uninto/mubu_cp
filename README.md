# mubu_cp

[![Release](https://img.shields.io/github/v/release/uninto/mubu_cp)](https://github.com/uninto/mubu_cp/releases/latest)
[![License: MIT](https://img.shields.io/github/license/uninto/mubu_cp)](LICENSE)

让 AI 助手读写[幕布](https://mubu.com)大纲笔记的 MCP 服务器。支持浏览、搜索、读取文档，新建、复制、移动、重命名、删除文档和文件夹，以及按节点追加、替换、删除内容。读写使用同一套 Markdown 扩展语法，覆盖幕布的大部分格式：粗斜体、颜色、高亮、公式、表格、图片、标签、节点关联、待办与提醒。

> 本项目调用幕布网页版的内部接口（`api2.mubu.com`），不是官方 API，幕布改版后可能失效。

## 安装

需要 Node.js 22.18 或更高版本（直接运行 TypeScript，无需构建）。

```sh
git clone https://github.com/uninto/mubu_cp.git
cd mubu_cp
npm install
```

## 获取令牌

1. 在浏览器登录 [mubu.com](https://mubu.com)。
2. 打开开发者工具 → Application（应用）→ Local Storage → `https://mubu.com`，复制 `Jwt-Token` 的值。
3. 把它设为环境变量 `MUBU_JWT_TOKEN`。

令牌等同于账号登录凭据，不要提交到仓库或分享给他人。

## 接入 MCP 客户端

Claude Code：

```sh
claude mcp add mubu_cp -e MUBU_JWT_TOKEN=你的令牌 -- node /绝对路径/mubu_cp/index.ts
```

其他客户端（Claude Desktop、Cursor 等）在 MCP 配置中加入：

```json
{
  "mcpServers": {
    "mubu_cp": {
      "command": "node",
      "args": ["/绝对路径/mubu_cp/index.ts"],
      "env": { "MUBU_JWT_TOKEN": "你的令牌" }
    }
  }
}
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `mubu_list_docs` | 列出文件夹内的子文件夹和文档（根目录 ID 为 `0`） |
| `mubu_recent` | 最近编辑的 20 篇文档 |
| `mubu_search` | 全文搜索文档和文件夹 |
| `mubu_get_doc` | 读取文档为 Markdown，长文档分页 |
| `mubu_create_doc` | 新建文档，可带初始内容 |
| `mubu_create_folder` | 新建文件夹 |
| `mubu_rename` | 重命名文档或文件夹 |
| `mubu_copy_doc` | 复制文档 |
| `mubu_move` | 移动文档或文件夹 |
| `mubu_write_doc` | 在文档末尾追加节点 |
| `mubu_update_node` | 替换一个节点的文字、开头标记和图片，子节点不变 |
| `mubu_delete_node` | 删除一个节点及其子节点（只能在幕布网页的历史版本中找回） |
| `mubu_batch_delete` | 删除文档和文件夹（不可恢复） |

加密的文档会在列表中标出，无法读写。

## 格式语法

`content_format=markdown` 时按下面的语法写入，`mubu_get_doc` 按同一语法读出，读出的内容可以原样写回。示例：

```markdown
- {h2}{emoji:💡}项目计划
  > 节点描述写在下一行，以 > 开头
  - [ ] {due:2026-01-31 09:30}{remind:before_1_hour}提交初稿 #工作
  - **粗体** *斜体* ==高亮== {red}红字{/red} {formula:E=mc^{2}}
  - 参见 [[本文档里另一个节点的文字]] 和 [官网](https://mubu.com)
  - ![截图](~/Pictures/shot.png)
```

完整规则（表格、转义、图片上传限制等）见 [src/tools.ts](src/tools.ts) 中的 `INSTRUCTIONS`。服务器启动时会把这段说明发给 MCP 客户端，AI 助手按它书写。

## 开发

```sh
npm test         # 运行测试
npm run check    # 类型检查 + 测试
```

## 许可证

[MIT](LICENSE)
