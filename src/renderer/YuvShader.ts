/**
 * VideoFrame → RGB shader used by WallRenderer.
 * The browser performs the VideoFrame color conversion during texture upload.
 * Uniforms:
 *   u_sampler: uploaded RGB texture
 *   u_offset / u_size: slot rect in canvas pixels
 *   u_videoSize: source video size (for aspect ratio)
 *   u_canvasSize: full canvas size
 */
// 着色器将视频纹理映射到画布矩形，尺寸参数用于保持视频的显示比例。

export const VERTEX_SHADER = /* glsl */ `#version 300 es
in vec2 a_pos;
in vec2 a_uv;
out vec2 v_uv;
uniform vec2 u_offset;
uniform vec2 u_size;
uniform vec2 u_canvasSize;
uniform vec2 u_videoSize;

void main() {
  // a_pos in [-1,1] → canvas pixel coords with offset/size
  vec2 px = (a_pos * 0.5 + 0.5) * u_size + u_offset;
  vec2 ndc = (px / u_canvasSize) * 2.0 - 1.0;
  v_uv = a_uv;
  // Keep u_videoSize alive (used for future aspect ratio handling)
  float _keepAlive = u_videoSize.x > 0.0 ? 1.0 : 1.0;
  gl_Position = vec4(ndc, 0.0, _keepAlive);
}
`;

export const FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_sampler;
uniform vec2 u_size;
uniform float u_radius;

void main() {
  vec2 distanceToCorner = min(v_uv, 1.0 - v_uv) * u_size;
  if (u_radius > 0.0 && (distanceToCorner.x < u_radius || distanceToCorner.y < u_radius)) {
    vec2 corner = max(vec2(u_radius) - distanceToCorner, vec2(0.0));
    if (length(corner) > u_radius) discard;
  }
  outColor = texture(u_sampler, v_uv);
}
`;
