// SPMS 技术问答 —— 运行时配置
// 部署时只需改这个文件，无需重新构建。
//   mode: 'mock'  浏览器内模拟接口，页面会显示「模拟模式」标识，不发任何网络请求
//         'real'  调用同源的 apiUrl（由 Linux Agent 提供的 CodeAgentCLI 问答服务）
// 说明：开发服务器 (server.mjs) 会按启动参数动态生成本文件；构建产物 dist/config.js 默认 real。
window.NETECO_QA_CONFIG = {
  mode: 'mock',
  apiUrl: '/api/ask',
  // 服务端按固定 IP 保存历史记录接口（未部署该接口时自动降级为本机存储；公用电脑设 localPersist: false 时默认自动关闭）
  historyUrl: '/api/history',
  // 本机持久保存开关：true 使用 localStorage + 服务端按 IP 同步（专人固定电脑）；
  // 公用电脑请设为 false（仅保存在当前标签页 sessionStorage，关页即清，且默认不同步服务端）
  localPersist: true,
  // CodeAgentCLI 检索知识库与源码可能较慢，前端超时略大于服务端超时
  timeoutMs: 300000,
  maxQuestionChars: 8000,
  // 默认界面风格：'warm' 暖调（默认，护眼编辑室悬浮岛工作台）| 'apple' 玻璃（浅色毛玻璃）| 'modern' 经典 | 'neo' 深色控制台
  theme: 'warm',
  // 可选：源码仓跳转地址模板（后端未返回 url 时，用 repo/branch/path/start/end 自动拼接内网 Git 地址）
  // 示例：'http://git.example.internal/{repo}/-/blob/{branch}/{path}#L{start}-L{end}'
  gitUrlTemplate: '',
  // 可选：输入框快捷模块 / 仓库范围筛选（部署后可在 dist/config.js 按 kbw.yaml 填写真实模块或仓库名）
  scopes: [
    { label: '动态建模', hint: '动态建模' },
    { label: '光伏子阵', hint: '子阵概览' },
    { label: '告警管理', hint: '告警' },
    { label: '采集调度', hint: '采集' },
    { label: '北向接口', hint: '北向' },
  ],
};
