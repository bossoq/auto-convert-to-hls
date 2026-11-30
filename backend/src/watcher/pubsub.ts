import { JWT } from 'google-auth-library'
import { PubSub, type Subscription } from '@google-cloud/pubsub'
import { ConferenceRecordsServiceClient } from '@google-apps/meet'
import { drive as googleDrive } from '@googleapis/drive'
import { rename, rm } from 'node:fs/promises'
import { createWriteStream, existsSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import type { videoProcess } from '@prisma/client'
import { logInfo, logError } from '../logger'

const SourcePath = process.env.SOURCE || '/source/'
const ProjectId = process.env.PROJECT_ID || ''
const TopicName = process.env.TOPIC_NAME || ''
const SubscriptionName = process.env.SUBSCRIPTION_NAME || ''
const ClientEmail = process.env.CLIENT_EMAIL || ''
const PrivateKey = (process.env.PRIVATE_KEY || '').replace(/\\n/g, '\n')
const Subject = process.env.SUBJECT || ''

export const pubsub = async (): Promise<Subscription> => {
  const pubsub = new PubSub({
    projectId: ProjectId,
    credentials: {
      client_email: ClientEmail,
      private_key: PrivateKey,
    },
  })

  const [topic] = await pubsub.topic(TopicName).get({ autoCreate: true })
  logInfo(`Topic ${topic.name} is ready`)

  const [subscription] = await topic
    .subscription(SubscriptionName)
    .get({ autoCreate: true })
  logInfo(`Subscription ${subscription.name} is ready`)

  return subscription
}

const saClient = new JWT({
  email: ClientEmail,
  key: PrivateKey,
  scopes: [
    'https://www.googleapis.com/auth/meetings.space.created',
    'https://www.googleapis.com/auth/meetings.space.readonly',
    'https://www.googleapis.com/auth/drive',
  ],
  subject: Subject,
})

// Created once and reused. A ConferenceRecordsServiceClient opens its own gRPC
// channel and is never garbage collected unless close()d, so building one per
// call leaks a channel for every Pub/Sub message and replayed row.
let meetClient: ConferenceRecordsServiceClient | undefined
const getMeetClient = () =>
  (meetClient ??= new ConferenceRecordsServiceClient({ authClient: saClient }))

const driveClient = googleDrive({ version: 'v3', auth: saClient })

export const getRecording = async (conferenceId: string): Promise<string[]> => {
  const [recordings] = await getMeetClient().listRecordings({
    parent: conferenceId,
  })
  const fileIds = recordings
    .map(
      (recording) =>
        recording.driveDestination && recording.driveDestination.file
    )
    .filter((fileId): fileId is string => fileId != null)
  return fileIds
}

export const getDriveFile = async (
  fileId: string,
  videoData: videoProcess,
  idx: number,
  multipleFiles: boolean
): Promise<string> => {
  const { createdAt } = videoData
  let fileName = `IKVideo_${createdAt
    .toISOString()
    .replaceAll('-', '')
    .replaceAll('T', '')
    .replaceAll(':', '')
    .slice(0, 14)}`
  if (multipleFiles) {
    fileName = `${fileName}_${idx}.mp4`
  } else {
    fileName = `${fileName}.mp4`
  }
  const fullPath = `${SourcePath}google/${fileName}`
  if (existsSync(fullPath)) {
    return fileName
  }

  // Stream straight to disk: recordings are routinely gigabytes, and
  // buffering one in memory before writing it balloons the process. The
  // .part name keeps a half-written download from passing the existsSync
  // check above on the next attempt.
  const partPath = `${fullPath}.part`
  try {
    const file = await driveClient.files.get(
      { fileId, alt: 'media' },
      { responseType: 'stream' }
    )
    await pipeline(file.data, createWriteStream(partPath))
    await rename(partPath, fullPath)
    return fileName
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => undefined)
    logError(`Failed to get Drive file ${fileId}: ${error}`)
    throw new Error('Failed to get file')
  }
}

export const getConferences = async (spaceName: string): Promise<string[]> => {
  const [conferences] = await getMeetClient().listConferenceRecords({
    filter: `space.name="${spaceName}"`,
  })
  const conferenceIds = conferences
    .map((conference) => conference.name)
    .filter((conferenceId): conferenceId is string => conferenceId != null)
  return conferenceIds
}
