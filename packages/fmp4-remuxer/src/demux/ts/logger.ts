/**
 * TS demux 内部日志门面。
 *
 * 迁移阶段保持原解析器的调用形式，避免解析代码依赖 mpegts.js 的全局日志器。
 * 后续可以通过 package 级日志配置替换这里，而不需要修改各 codec parser。
 */
class TsDemuxLogger {
  static e(tag: string, message: string): void {
    console.error(`[${tag || 'TsDemuxer'}] > ${message}`);
  }

  static w(tag: string, message: string): void {
    console.warn(`[${tag || 'TsDemuxer'}] > ${message}`);
  }

  static v(tag: string, message: string): void {
    console.debug(`[${tag || 'TsDemuxer'}] > ${message}`);
  }
}

export default TsDemuxLogger;
