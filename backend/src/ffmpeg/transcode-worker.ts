import { spawn } from 'child_process'
import { parentPort, workerData } from 'worker_threads'
import type { Queue } from '../types'
import {
  DefaultRenditions,
  DefaultFPS,
  TranscodeCommand,
} from './default-renditions'
import { logError } from '../logger'

const transcode = async () => {
  const { inputPath, outputPath } = workerData as Queue
  let commands: string[] = TranscodeCommand.concat(['-i', inputPath])
  for (let i = 0, len = DefaultRenditions.length; i < len; i++) {
    const r = DefaultRenditions[i]
    commands = commands.concat([
      '-vf',
      `scale_npp=-1:${r.height},fps=${DefaultFPS}`,
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p4',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-sc_threshold',
      '0',
      '-g',
      '90',
      '-hls_time',
      r.hlsTime,
      '-hls_playlist_type',
      'vod',
      '-b:v',
      r.bv,
      '-maxrate',
      r.maxrate,
      '-bufsize',
      r.bufsize,
      '-b:a',
      r.ba,
      '-hls_segment_filename',
      `${outputPath}/${r.ts_title}_%03d.ts`,
      `${outputPath}/${r.height}.m3u8`,
    ])
  }
  const child = spawn('ffmpeg', commands)
  let currentFrames = 0
  let currentFPS = 0
  let currentSpeed = 0

  const parseProgress = (logs: string) => {
    const frameMatches = [...logs.matchAll(/frame=\s*(\d+)/g)]
    const fpsMatches = [...logs.matchAll(/fps=\s*(\d+\.?\d*)/g)]
    const speedMatches = [...logs.matchAll(/speed=\s*(\d+\.?\d*)x/g)]
    if (
      frameMatches.length === 0 &&
      fpsMatches.length === 0 &&
      speedMatches.length === 0
    )
      return
    if (frameMatches.length > 0)
      currentFrames = parseInt(frameMatches[frameMatches.length - 1][1])
    if (fpsMatches.length > 0)
      currentFPS = parseFloat(fpsMatches[fpsMatches.length - 1][1])
    if (speedMatches.length > 0)
      currentSpeed = parseFloat(speedMatches[speedMatches.length - 1][1])
    parentPort?.postMessage({
      progress: { frames: currentFrames, fps: currentFPS, speed: currentSpeed },
    })
  }

  // Only the tail of ffmpeg's stderr is kept for the failure log. ffmpeg
  // prints a progress line about twice a second, so an unbounded buffer grows
  // for the whole length of the job.
  const StderrTailLimit = 64 * 1024
  let stderrBuffer = ''
  let resultSent = false
  // Report exactly once: { done } only for a clean ffmpeg exit, { failed }
  // otherwise, so the parent never publishes a half-written rendition set.
  const sendResult = (failure?: string) => {
    if (resultSent) return
    resultSent = true
    parentPort?.postMessage(failure ? { failed: failure } : { done: true })
  }

  child.stdout.on('data', (data) => {
    parseProgress(data.toString())
  })
  child.stderr.on('data', (data) => {
    const str = data.toString()
    stderrBuffer += str
    if (stderrBuffer.length > StderrTailLimit * 2)
      stderrBuffer = stderrBuffer.slice(-StderrTailLimit)
    parseProgress(str)
  })
  child.on('error', (err) => {
    logError(`TRANSCODE SPAWN ERROR: ${err}`)
    sendResult(`spawn error: ${err}`)
  })

  child.on('close', (code) => {
    if (code !== 0) {
      logError(`TRANSCODE FAILED (exit ${code}):\n${stderrBuffer}`)
      sendResult(`ffmpeg exited with code ${code}`)
      return
    }
    sendResult()
  })
}

transcode()
