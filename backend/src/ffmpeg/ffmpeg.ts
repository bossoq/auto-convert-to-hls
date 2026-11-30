import { Worker } from 'worker_threads'
import { DefaultRenditions, DefaultFPS } from './default-renditions'
import fs from 'fs'
import path from 'path'
import type { PrismaClient } from '@prisma/client'
import { prisma } from '../db'
import type { Options, Queue } from '../types'
import { logInfo, logError } from '../logger'

const VodBaseUrl = process.env.VOD_BASE_URL || 'https://vod.supapanya.com'

interface SocketEmitter {
  emit(event: string, data: unknown): boolean | void
}

type TranscodeWorkerMessage =
  | { progress: { frames: number; fps: number; speed: number } }
  | { done: true }
  | { failed: string }

// Workers live next to this file: compiled .js in production (dist/), .ts
// under ts-node-dev. Only the .ts case needs a TypeScript loader, and it gets
// the transpile-only one — a type-checking compiler per worker thread costs
// hundreds of MB.
const WorkerExt = path.extname(__filename)
const workerFile = (name: string) => path.join(__dirname, `${name}${WorkerExt}`)
const workerOptions = (queue: Queue) => ({
  workerData: queue,
  ...(WorkerExt === '.ts'
    ? { execArgv: ['-r', 'ts-node/register/transpile-only'] }
    : {}),
})

export class Transcoder {
  private busy: boolean
  private queue: Queue[]
  private options: Options
  private name: string
  private totalFramesCount: number
  private currentFrames: number
  private currentFPS: number
  private currentSpeed: number
  private prisma: PrismaClient
  private io: SocketEmitter | null

  constructor(options?: Options) {
    this.busy = false
    this.queue = []
    this.options = options || {}
    this.name = ''
    this.totalFramesCount = 0
    this.currentFrames = 0
    this.currentFPS = 0
    this.currentSpeed = 0
    this.prisma = prisma
    this.io = null
  }

  setIO(io: SocketEmitter) {
    this.io = io
  }

  add(queue: Queue) {
    if (this.queue.find((q) => q.name === queue.name)) return
    if (this.name === queue.name) return
    this.queue.push(queue)
    this.socketSend()
    this.start()
  }

  bulkAdd(queues: Queue[]) {
    for (const queue of queues) {
      if (this.queue.find((q) => q.name === queue.name)) continue
      if (this.name === queue.name) continue
      this.queue.push(queue)
    }
    this.socketSend()
    this.start()
  }

  getStatus() {
    return {
      busy: this.busy,
      job: this.name,
      currentFrames: this.currentFrames,
      totalFramesCount: this.totalFramesCount,
      fps: this.currentFPS,
      speed: this.currentSpeed,
      progress:
        this.totalFramesCount > 0
          ? ((this.currentFrames / this.totalFramesCount) * 100).toFixed(2)
          : '0.00',
    }
  }

  getQueue() {
    return {
      length: this.queue.length,
      queue: this.queue,
    }
  }

  private start() {
    if (this.busy) return
    if (this.queue.length === 0) return
    const queue = this.queue.shift()
    if (!queue) return
    this.name = queue.name
    this.busy = true
    this.socketSend()
    this.createHLS(queue)
  }

  private async createHLS(queue: Queue) {
    this.socketSend()
    if (this.options.showLogs) logInfo(`Starting Job: ${this.name}`)
    try {
      const outputPath = await this.makeOutputDir(queue)
      if (this.options.showLogs) logInfo(`Create Output Path: ${outputPath}`)
    } catch (err) {
      logError(`Cannot prepare output for ${queue.name}: ${err}`)
      this.done()
      return
    }
    this.getFramesCount(queue)
    this.screenshot(queue)
    this.transcode(queue)
  }

  private done() {
    this.busy = false
    this.name = ''
    this.totalFramesCount = 0
    this.currentFrames = 0
    this.currentFPS = 0
    this.currentSpeed = 0
    this.socketSend()
    this.start()
  }

  private moveFinished(queue: Queue): string {
    const movePath = `${queue.inputPath.replace(
      `${queue.name}.mp4`,
      ''
    )}converted/${queue.name}.mp4`
    try {
      fs.renameSync(queue.inputPath, movePath)
      if (this.options.showLogs) logInfo(`Move File: ${movePath}`)
    } catch (err) {
      logError(`Cannot move finished file ${queue.inputPath}: ${err}`)
    }
    this.socketSend()
    return movePath
  }

  private getFramesCount(queue: Queue) {
    let fps = 0
    let framesCount = 0
    let fpsReady = false
    let framesReady = false

    const tryCalculate = () => {
      if (!fpsReady || !framesReady || fps === 0) return
      const computed = parseInt(((framesCount * DefaultFPS) / fps).toFixed(0))
      this.totalFramesCount = Math.max(this.totalFramesCount, computed)
      if (this.options.showLogs)
        logInfo(`Total Frames: ${this.totalFramesCount}`)
      this.socketSend()
    }

    const fpsWorker = new Worker(
      workerFile('fpscheck-worker'),
      workerOptions(queue)
    )
    fpsWorker.on('message', (msg: number | { error: string }) => {
      if (typeof msg !== 'number') {
        logError(`fpscheck-worker error: ${msg.error}`)
        return
      }
      if (this.options.showLogs) logInfo(`Input FPS: ${msg}`)
      fps = msg
      fpsReady = true
      tryCalculate()
    })
    fpsWorker.on('error', (err) => {
      logError(`Cannot get FPS: ${err}`)
    })
    fpsWorker.on('exit', (code) => {
      if (code !== 0)
        logError(new Error(`fpscheck-worker stopped with exit code ${code}`))
    })

    const framecountWorker = new Worker(
      workerFile('framecount-worker'),
      workerOptions(queue)
    )
    framecountWorker.on('message', (msg: number | { error: string }) => {
      if (typeof msg !== 'number') {
        logError(`framecount-worker error: ${msg.error}`)
        return
      }
      framesCount = msg
      framesReady = true
      tryCalculate()
    })
    framecountWorker.on('error', (err) => {
      logError(`Cannot get frames count: ${err}`)
    })
    framecountWorker.on('exit', (code) => {
      if (code !== 0)
        logError(new Error(`framecount-worker stopped with exit code ${code}`))
    })
  }

  private screenshot(queue: Queue) {
    const screenshotWorker = new Worker(
      workerFile('screenshot-worker'),
      workerOptions(queue)
    )
    screenshotWorker.on('message', (msg: string | { error: string }) => {
      if (typeof msg !== 'string') {
        logError(`screenshot-worker error: ${msg.error}`)
        return
      }
      if (this.options.showLogs) logInfo(msg)
      logInfo('Screenshot worker done')
    })
    screenshotWorker.on('error', (err) => {
      logError(`Cannot get screenshot: ${err}`)
    })
    screenshotWorker.on('exit', (code) => {
      if (code !== 0)
        logError(new Error(`screenshot-worker stopped with exit code ${code}`))
    })
  }

  private transcode(queue: Queue) {
    const transcodeWorker = new Worker(
      workerFile('transcode-worker'),
      workerOptions(queue)
    )
    let resultReceived = false
    transcodeWorker.on('message', (msg: TranscodeWorkerMessage) => {
      if ('progress' in msg) {
        this.currentFrames = msg.progress.frames
        this.currentFPS = msg.progress.fps
        this.currentSpeed = msg.progress.speed
        if (this.currentFrames > this.totalFramesCount)
          this.totalFramesCount = this.currentFrames
        if (this.options.showLogs) {
          const progressPct =
            this.totalFramesCount > 0
              ? ((this.currentFrames / this.totalFramesCount) * 100).toFixed(2)
              : '0.00'
          logInfo(
            `Job: ${
              this.name
            } | Progress: ${progressPct}% | FPS: ${this.currentFPS.toFixed(
              2
            )} | Speed: ${this.currentSpeed.toFixed(2)}`
          )
        }
        this.socketSend()
      }
      if ('failed' in msg) {
        resultReceived = true
        // Leave the source in place (retried on next startup scan / pubsub
        // replay) and do not write index.m3u8 or publish a broken video.
        logError(`Transcode failed for ${queue.name}: ${msg.failed}`)
        this.done()
      }
      if ('done' in msg) {
        resultReceived = true
        if (this.options.showLogs) logInfo('Transcode worker done')
        this.finish(queue)
          .catch((err) => logError(`Cannot finish ${queue.name}: ${err}`))
          .finally(() => {
            this.done()
          })
      }
    })
    transcodeWorker.on('error', (err) => {
      logError(`Cannot transcode: ${err}`)
    })
    transcodeWorker.on('exit', (code) => {
      if (code !== 0) {
        logError(new Error(`transcode-worker stopped with exit code ${code}`))
        if (!resultReceived) this.done()
      }
    })
  }

  // Runs only after a clean transcode: the master playlist is written last so
  // a folder never advertises renditions that were not fully produced.
  private async finish(queue: Queue) {
    const masterPlaylist = await this.writePlaylist(queue)
    if (this.options.showLogs)
      logInfo(`Create Master Playlist: ${masterPlaylist}`)
    this.moveFinished(queue)
    await this.autoPublish(queue)
  }

  private makeOutputDir(queue: Queue): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        const outputPath = `${queue.outputPath}`
        if (!fs.existsSync(outputPath)) {
          fs.mkdirSync(outputPath, { recursive: true })
        }
        resolve(outputPath)
      } catch (err) {
        reject(err)
      }
    })
  }

  private writePlaylist(queue: Queue): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        let m3u8Playlist = `#EXTM3U
#EXT-X-VERSION:3`
        const renditions = DefaultRenditions
        for (let i = 0, len = renditions.length; i < len; i++) {
          const r = renditions[i]
          m3u8Playlist += `
#EXT-X-STREAM-INF:BANDWIDTH=${r.bv.replace('k', '000')},RESOLUTION=${r.width}x${
            r.height
          }
${r.height}.m3u8`
        }
        const m3u8Path = `${queue.outputPath}/index.m3u8`
        fs.writeFileSync(m3u8Path, m3u8Playlist)
        resolve(m3u8Path)
      } catch (err) {
        reject(err)
      }
    })
  }

  private async autoPublish(queue: Queue) {
    if (queue.autoPublish) {
      if (queue.meta) {
        if (this.options.showLogs) logInfo(`Auto Publish ${queue.name}`)
        await this.prisma.videoProcess.update({
          where: {
            id: queue.meta.id,
          },
          data: {
            processed: true,
          },
        })
        await this.prisma.videoTable.create({
          data: {
            name: queue.meta.className,
            baseUrl: `${VodBaseUrl}/${queue.name}`,
            type: 'vod',
            allowAll: false,
            fileType: 'HLS',
            videoAccess: {
              create: queue.meta.participants.map((userId) => ({
                userId: BigInt(userId),
              })),
            },
          },
        })
        if (this.options.showLogs) logInfo(`Auto Publish Done!`)
      }
    }
    this.socketSend()
  }

  private socketSend() {
    this.io?.emit('status', this.getStatus())
    this.io?.emit('queue', this.getQueue())
  }
}
