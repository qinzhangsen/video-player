import * as WebSocket from 'ws'
const { WebSocketServer } = WebSocket

// ===== 配置 =====
const PORT = 8086
const DEVICE_WS_URL = 'ws://172.168.3.25'

// ===== 重连配置 =====
const RECONNECT_INTERVAL = 3000 // 重连间隔(ms)
const MAX_RECONNECT_ATTEMPTS = 10 // 最大重连次数
const HEARTBEAT_INTERVAL = 30000 // 心跳间隔(ms)
const HEARTBEAT_TIMEOUT = 10000 // 心跳超时(ms)

// ===== 前端客户端列表 =====
const clients: Set<WebSocket.WebSocket> = new Set()

// ===== 设备连接状态 =====
let deviceWS: WebSocket.WebSocket | null = null
let reconnectAttempts = 0
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | null = null

// ===== WebSocket 服务 =====
const wss = new WebSocketServer({ port: PORT })

console.log(`前端 WebSocket 服务已启动，端口 ${PORT}`)

// ===== 前端连接处理 =====
wss.on('connection', (ws: WebSocket.WebSocket) => {
  console.log('前端客户端连接，当前连接数:', clients.size + 1)
  clients.add(ws)

  ws.on('close', () => {
    console.log('前端客户端断开，当前连接数:', clients.size)
    clients.delete(ws)
  })

  ws.on('error', (err: Error) => {
    console.error('前端 WS 错误:', err.message)
    clients.delete(ws)
  })

  ws.on('pong', () => {
    // 收到心跳响应，重置超时计时器
    if (heartbeatTimeoutTimer) {
      clearTimeout(heartbeatTimeoutTimer)
      heartbeatTimeoutTimer = null
    }
  })
})

// ===== 广播消息到所有客户端 =====
function broadcast(data: Buffer | ArrayBuffer | Buffer[]): void {
  clients.forEach((client) => {
    try {
      client.send(data);
    } catch (err) {
      console.error('发送消息到客户端失败:', err)
      clients.delete(client)
    }
  })
}

// ===== 心跳 =====
function startHeartbeat(): void {
  stopHeartbeat()

  heartbeatTimer = setInterval(() => {
    if (deviceWS && deviceWS.readyState === WebSocket.OPEN) {
      deviceWS.ping()
      console.log('发送设备心跳')

      // 设置心跳超时
      heartbeatTimeoutTimer = setTimeout(() => {
        console.warn('设备心跳超时，关闭连接')
        if (deviceWS) {
          deviceWS.terminate()
        }
        reconnectDevice()
      }, HEARTBEAT_TIMEOUT)
    }
  }, HEARTBEAT_INTERVAL)
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  if (heartbeatTimeoutTimer) {
    clearTimeout(heartbeatTimeoutTimer)
    heartbeatTimeoutTimer = null
  }
}

// ===== 连接真实设备 =====
function connectDevice(): void {
  if (deviceWS) {
    deviceWS.removeAllListeners()
    if (deviceWS.readyState === WebSocket.OPEN || deviceWS.readyState === WebSocket.CONNECTING) {
      deviceWS.terminate()
    }
    deviceWS = null
  }

  console.log(`正在连接设备: ${DEVICE_WS_URL}`)
  deviceWS = new WebSocket.WebSocket(DEVICE_WS_URL)

  deviceWS.on('open', () => {
    console.log('已连接真实设备')
    reconnectAttempts = 0
    // startHeartbeat()

    // 使用 setImmediate 确保连接状态已完全建立
    setImmediate(() => {
      // if (!deviceWS || deviceWS.readyState !== WebSocket.OPEN) {
      //   console.warn('设备连接状态异常，跳过初始化消息')
      //   return
      // }

      // 登录设备
      sendToDevice({
        cmd: 1002,
        data: {
          "user": "admin",
          "passwd": "2f0c39a9922b67e809811b88d81728c2",
          "key": "AGKnAG",
          "client_type": 1
        }
      })

      // 请求视频流
      sendToDevice({
        cmd: 4000,
        data: { chn: 0, st_type: 1, oper: 0 }
      })

      sendToDevice({
        cmd: 4018,
        data: { chn: 0, st_type: 1 }
      })

      sendToDevice({
        "cmd": 4042,
        "data": {
          "chn": 0,
          "oper": 0
        }
      })
    })
  })

  // ===== 实时转发数据 =====
  deviceWS.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    // 重置心跳超时
    // if (heartbeatTimeoutTimer) {
    //   clearTimeout(heartbeatTimeoutTimer)
    //   heartbeatTimeoutTimer = null
    // }
   // console.log('message')
    // 转发到所有前端客户端
    broadcast(data as Buffer)
  })

  deviceWS.on('error', (err: Error) => {
    console.error('设备 WS 错误:', err.message)
  })

  deviceWS.on('close', (code: number, reason: Buffer) => {
    console.log(`设备连接关闭，code: ${code}, reason: ${reason.toString()}`)
    stopHeartbeat()
    reconnectDevice()
  })

  deviceWS.on('ping', () => {
    console.log('收到设备 ping')
  })

  deviceWS.on('pong', () => {
    console.log('收到设备 pong')
  })
}

// ===== 发送消息到设备 =====
function sendToDevice(message: object): void {
  try {
    deviceWS.send(JSON.stringify(message))
    console.log(`已发送消息到设备: cmd=${(message as { cmd: number }).cmd}`)
  } catch (err) {
    console.error('发送消息到设备失败:', err)
  }
}

// ===== 重连设备 =====
function reconnectDevice(): void {
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    console.error(`已达到最大重连次数 (${MAX_RECONNECT_ATTEMPTS})，停止重连`)
    return
  }

  reconnectAttempts++
  const delay = Math.min(RECONNECT_INTERVAL * reconnectAttempts, 30000)

  console.log(`${delay / 1000}秒后尝试第 ${reconnectAttempts} 次重连...`)

  setTimeout(() => {
    connectDevice()
  }, delay)
}

// ===== 优雅关闭 =====
function gracefulShutdown(): void {
  console.log('正在关闭服务...')

  // 停止心跳
  stopHeartbeat()

  // 关闭所有前端连接
  clients.forEach((client) => {
    try {
      client.close(1001, 'Server shutdown')
    } catch (err) {
      console.error('关闭客户端连接失败:', err)
    }
  })
  clients.clear()

  // 关闭设备连接
  if (deviceWS) {
    try {
      deviceWS.close(1001, 'Server shutdown')
    } catch (err) {
      console.error('关闭设备连接失败:', err)
    }
    deviceWS = null
  }

  // 关闭 WebSocket 服务
  wss.close(() => {
    console.log('WebSocket 服务已关闭')
    process.exit(0)
  })
}

// 处理进程信号
process.on('SIGINT', gracefulShutdown)
process.on('SIGTERM', gracefulShutdown)
process.on('uncaughtException', (err) => {
  console.error('未捕获的异常:', err)
  gracefulShutdown()
})

// ===== 启动连接设备 =====
connectDevice()
