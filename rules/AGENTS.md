# Zee 自动驾驶入口路由（v5.4.0）

- **不劫持闲聊**：纯问答、代码解释或单行琐碎问题直答，不加载流程。
- **自动路由**：工程交付加载 `skills/zee/SKILL.md` 直通闭环（仅不可逆红线或显式 `/zee-plan` 停门）；问“为什么这样写/选 X”加载 `skills/zee-why/SKILL.md`；问进度或“说人话”加载 `skills/zee-catchup/SKILL.md`；其余专项仅显式调用。
- **AGY 子代理 1× 铁律**：禁调 `define_subagent` 或 `--agent`；`invoke_subagent` 仅用内置 `TypeName: "self"` 或 `"research"`，固定 `Model: "inherit"`，优先消费 `resolve-model` 的 `briefFile`。
