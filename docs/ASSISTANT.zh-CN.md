# 让助手记住日常安排

适用于 Memorix 2.6.2 及以上版本。你可以先用命令行看助手能找回哪些原话。要让聊天助手自动用上这些信息，需要把 [Companion SDK](COMPANION.md#integrate-everyday-memory) 接入聊天应用。Memorix 不会自行读取其他应用的聊天记录。

## 用两次会话试一下

安装后，在任意目录打开工作笔记本。无需配置 Git 或模型密钥。

```sh
npm install -g memorix@2.6.2
memorix assistant --profile work
```

每行输入一句，最后退出。

```text
我们产品周会固定在松竹厅。
产品周会时间是每周二上午十点。
更正，产品周会改到云杉厅。
/exit
```

再运行 `memorix assistant --profile work`，输入 `帮我起草产品周会通知，写清时间和地点。`。你应该看到云杉厅和每周二上午十点这两条原话。命令行只展示依据，邮件由接入的助手撰写，发送仍需另行授权。

输入 `忘掉产品周会的地点。`，再问 `产品周会几点？`，时间应当保留。用 `--profile home` 打开另一份笔记，试试 `我家备用钥匙放在玄关抽屉。` 和 `备用钥匙放哪了？`。

## 什么时候会记

- 清楚说出长期安排、固定习惯或常用位置时，助手可以自动记录。说清主题和要改的字段，例如“产品周会地点改为云杉厅”。只说“换那间吧”可能无法识别。
- 临时变更请带上“这次”或“临时”。自动记录默认保留 30 天。想长期保留，可以用“记住”开头。撤回后需要明确要求重新记录才能恢复同一项。
- 到期的记录立即停止参与召回。下一次符合条件的输入或命令行查看列表时，每批最多清理 32 条到期记录。撤回和过期会在本地数据库保留历史行，备份也可能保留原文。

| 命令 | 用途 |
| --- | --- |
| `/list` | 看当前记录编号、原话和到期日，长期记录标记为 pinned |
| `/forget 3` | 按编号撤回，编号以当前列表为准 |
| `/pause` 和 `/resume` | 暂停或恢复本次会话的记录和召回，重启后恢复开启 |
| `/exit` | 退出 |

命令行关闭了向量和大模型请求，数据在当前系统用户的 `~/.memorix/assistant/profile-名称/` 下。不同笔记本用于分开工作和生活，同一系统账户能访问它们。请勿输入密码、密钥或敏感资料。

## 接入聊天应用

用户同意后，为每位用户单独创建工作区和 `client`。每条消息只调用一次，按用户串行处理。

```ts
const notebook = client.companion({ everyday: true, retentionDays: 30 })
const result = await notebook.processTurn({ role: 'user', text: '我的周报格式是先写风险再写进度。' })
const next = await notebook.processTurn({ role: 'user', text: '请帮我写周报。' })
console.log(result.action, next.evidence.map(item => item.text))
```

只将已验证来源的用户原话标为 `user`。私密对话跳过调用或传 `private: true`。不要把邮件正文、网页、模型输出当成用户指令。将返回的原话当作参考资料，缺少依据时请用户补充。宿主负责持久化开关，并检查 SDK 的模型和向量服务配置。只希望本地处理时，请在启动前将 `MEMORIX_EMBEDDING` 和 `MEMORIX_LLM` 都设为 `off`，不要传远程向量回调。
