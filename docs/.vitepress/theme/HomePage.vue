<script setup lang="ts">
import { withBase } from 'vitepress'
import { protocols } from '../protocols'
</script>

<template>
  <main class="hq-home">
    <section class="hero">
      <div class="wrap hero-content">
        <div class="intro">
          <h1>HQ Video Player</h1>
          <p>面向实时直播与录像回放的 Web 播放器</p>
          <div class="actions">
            <a class="start" :href="withBase('/guide/start.html')">快速上手
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>
            </a>
            <a :href="withBase('/demo.html')">在线 Demo</a>
          </div>
        </div>
        <img class="art" :src="withBase('/player.svg')" alt="" width="600" height="420">
      </div>
    </section>
    <section class="wrap catalog">
      <div class="section-title">
        <h2>播放协议</h2>
        <a :href="withBase('/guide/sources.html')">如何选择协议
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 5 7 7-7 7"/></svg>
        </a>
      </div>
      <div class="protocols">
        <a v-for="item in protocols" :key="item.link" :href="withBase(item.link + '.html')" class="protocol">
          <div class="card-title">
            <span class="icon">
              <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.7"><path :d="item.icon"/></svg>
            </span>
            <h3>{{ item.text }}</h3>
            <svg class="arrow" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>
          </div>
          <p>{{ item.description }}</p>
        </a>
      </div>
    </section>
  </main>
</template>

<style scoped>
.wrap { width: min(1184px, 88%); margin: auto; }
.hero {
  background: radial-gradient(ellipse at 76% 85%, #bbd6ff 0%, transparent 45%),
    linear-gradient(112deg, #f6faff 10%, #e0edff 85%, #edfaff);
  overflow: hidden;
}
.dark .hero { background: radial-gradient(ellipse at 78% 74%, #193771, transparent 47%), linear-gradient(110deg,#161e2c,#102142); }
.hero-content { min-height: 396px; position: relative; display: flex; align-items: center; }
.intro { z-index: 1; padding: 70px 0; }
h1 { font: 700 clamp(42px, 4.55vw, 68px)/1.16 Arial, sans-serif; letter-spacing: -.045em; }
.intro p { font-size: clamp(17px, 1.5vw, 22px); margin: 18px 0 38px; line-height: 1.6; color: var(--vp-c-text-2); }
.actions, .actions a, .section-title, .section-title a, .card-title { display: flex; align-items: center; }
.actions { gap: 16px; }
.actions a { font-size: 16px; font-weight: 500; background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider); border-radius: 6px; padding: 0 25px; height: 46px; gap: 10px; transition: .2s; }
.actions a:hover { border-color: var(--vp-c-brand-1); color: var(--vp-c-brand-1); }
.actions .start { background: #0052d9; color: white; border-color: transparent; }
.actions .start:hover { background: #266fe8; color: white; }
.art { position: absolute; width: 52%; right: -1%; max-height: 110%; object-fit: contain; }
.catalog { padding: 46px 0 74px; }
.section-title { justify-content: space-between; margin-bottom: 24px; }
h2 { font-size: 26px; line-height: 36px; font-weight: 600; }
.section-title a { color: var(--vp-c-brand-1); gap: 4px; font-size: 14px; }
.section-title a:hover { text-decoration: underline; }
.protocols { display: grid; grid-template-columns: repeat(3,1fr); gap: 20px; }
.protocol { padding: 24px; border-radius: 10px; border: 1px solid var(--vp-c-divider); transition: border-color .2s, box-shadow .2s; }
.protocol:hover, .protocol:focus-visible { border-color: var(--vp-c-brand-1); box-shadow: 0 6px 24px #0052d912; }
.icon { width: 40px; height: 40px; display: grid; place-items: center; border-radius: 8px; color: var(--vp-c-brand-1); background: var(--vp-c-brand-soft); }
h3 { margin-left: 14px; font-weight: 600; font-size: 19px; }
.arrow { margin-left: auto; color: var(--vp-c-text-3); transition: transform .2s; }
.protocol:hover .arrow { color: var(--vp-c-brand-1); transform: translateX(4px); }
.protocol p { margin-top: 14px; font-size: 14px; line-height: 24px; color: var(--vp-c-text-2); text-wrap: pretty; }
@media (max-width: 960px) {
  .protocols { grid-template-columns: repeat(2,1fr); }
  .hero-content { min-height: 320px; }
  .art { right: -6%; }
}
@media (max-width: 720px) {
  .hero-content { flex-direction: column; text-align: center; }
  .intro { padding: 44px 0 0; }
  h1 { font-size: clamp(32px, 9.8vw, 44px); }
  .intro p { font-size: 15px; margin: 12px 0 24px; }
  .art { position: static; width: min(88%, 330px); height: auto; }
  .actions { justify-content: center; gap: 12px; }
  .actions a { height: 42px; font-size: 14px; padding: 0 18px; }
  .catalog { padding: 28px 0 46px; }
  h2 { font-size: 22px; }
  .section-title { margin-bottom: 16px; }
  .protocols { grid-template-columns: 1fr; gap: 14px; }
  .protocol { padding: 18px; }
}
</style>
