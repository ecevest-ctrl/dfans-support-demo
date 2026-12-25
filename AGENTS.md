# dFans AI 客服维护约定

默认只调整 kb/shared 中的业务内容。人格语气改 system_prompt.md，事实改 knowledge.md，场景处理和回答示例改 guidelines.md，固定问答改 canonical_faqs.json。检查关联内容，勿改变问答 JSON 结构。更新答案时同时检查相近问法和退款、提现、KYC 等边界。不要把渠道身份、强制语言、内部输出标记、部署配置或密钥放进共享内容。网页渠道规则在 kb/web。邮件路径及旧版 kb 根目录文件保持独立。

日常修改只提交预览。运行 node --test test/demo-kb.test.js，确认演示站部署完成，用标准问题和改写问题分别测试，保留实际测试的完整 commit SHA。不要根据当前 main 猜测用户试过的版本。

只有用户明确要求发布正式环境或回滚时，才更新 deploy/production.json。先 git fetch origin main 并在干净、最新的 main 上执行 node scripts/release.cjs <已测试的40位提交SHA>。若无法确定版本，先询问。回滚使用历史发布标记中的有效 SHA，不能用空值回滚。对照目标版本检查四份共享文件，核对变更后仅提交发布标记，按仓库规则推送或发起合并。不要绕过审批。合入 main 后告诉用户“已提交发布请求”，仅在生产服务确认加载该 SHA 后才能说“已生效”。发布脚本不执行目标提交中的代码。
