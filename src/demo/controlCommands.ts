import type { Player } from '../core/Player';

/** 管理平台的业务结果类型；组件库通用控制层不依赖此结构。 */
export interface SwitchStreamResult {
  streamType: 0 | 1;
  status: string;
  codec: string;
  mediaEpoch: number;
}

/**
 * 平台侧封装示例：通过当前播放面的通用句柄下发业务命令并解释设备结果。
 * 此文件仅用于演示，不从组件库入口导出，也不会打包进播放器库。
 */
export async function switchDemoStream(player: Player, streamType: 0 | 1): Promise<SwitchStreamResult> {
  const control = player.getWebRtcControl();
  if (!control) throw new Error('当前播放会话没有控制通道');
  const response = await control.request<SwitchStreamResult>({ command: 'switchStream', params: { streamType } });
  if (player.getWebRtcControl() !== control) throw new Error('播放会话已更换，忽略旧切流结果');
  if (response.code !== 0) {
    throw Object.assign(new Error(response.msg || `设备切流失败：${response.code}`), { deviceCode: response.code });
  }
  if (!response.data || (response.data.streamType !== 0 && response.data.streamType !== 1)) {
    throw new Error('设备未返回有效的实际码流类型');
  }
  // 返回设备实际值，界面不能直接把请求中的目标值当作已生效结果。
  return response.data;
}
