// 在样式渲染前确定界面风格，避免切换闪烁。
// 优先级：网址参数 ?theme= > 用户上次的选择 > config.js 的 theme > apple
// 切换器只显示「默认 / 经典」；「前卫」(neo) 是隐藏样式，用 ?theme=neo 或 config.js 启用。
(function () {
  var THEMES = ['apple', 'modern', 'neo'];
  var KEY = 'neteco-qa:theme';
  var t = '';
  try {
    var m = /[?&]theme=([a-z]+)/.exec(window.location.search);
    if (m && THEMES.indexOf(m[1]) >= 0) { t = m[1]; window.localStorage.setItem(KEY, t); }
  } catch (e) { /* 忽略 */ }
  if (!t) { try { t = window.localStorage.getItem(KEY) || ''; } catch (e) { /* 存储不可用 */ } }
  if (THEMES.indexOf(t) < 0) t = (window.NETECO_QA_CONFIG || {}).theme;
  if (THEMES.indexOf(t) < 0) t = 'apple';
  document.documentElement.setAttribute('data-theme', t);
})();
