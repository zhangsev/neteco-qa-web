// SPMS 技术问答 —— 运行时配置
// 部署时只需改这个文件，无需重新构建。
//   mode: 'mock'  浏览器内模拟接口，页面会显示「模拟模式」标识，不发任何网络请求
//         'real'  调用同源的 apiUrl（由 Linux Agent 提供的 CodeAgentCLI 问答服务）
// 说明：开发服务器 (server.mjs) 会按启动参数动态生成本文件；构建产物 dist/config.js 默认 real。
window.NETECO_QA_CONFIG = {
  mode: 'mock',
  apiUrl: '/api/ask',
  // CodeAgentCLI 检索知识库与源码可能较慢，前端超时略大于服务端超时
  timeoutMs: 300000,
  maxQuestionChars: 8000,
  // 默认界面风格：'apple' 默认（Apple + 浅色玻璃）| 'modern' 经典 | 'neo' 前卫（隐藏样式，不在切换器中，也可用网址 ?theme=neo 打开）。用户在页面上切换后，选择保存在本机浏览器（只存风格，不存问答）
  theme: 'apple',
};
