import type { Repo } from '@pierre/storage'
import { RoomSnapshot } from '@tldraw/sync-core'

const TEXT_DECODER = new TextDecoder()
const TEXT_ENCODER = new TextEncoder()
const TAR_BLOCK = 512

function isMetaJson(name: string) {
	return name === 'meta.json' || name.endsWith('/meta.json')
}

function isTombstonesJson(name: string) {
	return name === 'tombstones.json' || name.endsWith('/tombstones.json')
}

function isRecordFile(name: string) {
	return name.includes('/records/') || name.startsWith('records/')
}

function openTarStream(repo: Repo, ref: string) {
	return repo.getArchiveStream({ ref }).then((resp) => {
		const decompressed = resp.body!.pipeThrough(new DecompressionStream('gzip'))
		return decompressed.getReader()
	})
}

/**
 * Reconstruct a RoomSnapshot from a Pierre repo at a given ref.
 * Buffers everything in memory — use only for restore (rare, user-initiated).
 */
export async function reconstructSnapshotFromPierre(
	repo: Repo,
	ref: string
): Promise<RoomSnapshot> {
	const reader = await openTarStream(repo, ref)

	let meta: any = null
	let tombstones: Record<string, number> = {}
	const documents: Array<{ state: any; lastChangedClock: number }> = []

	for await (const entry of readTarEntries(reader)) {
		if (isMetaJson(entry.name)) {
			meta = JSON.parse(entry.data)
		} else if (isTombstonesJson(entry.name)) {
			tombstones = JSON.parse(entry.data)
		} else if (isRecordFile(entry.name)) {
			const { state, lastChangedClock } = JSON.parse(entry.data)
			documents.push({ state, lastChangedClock })
		}
	}

	if (!meta) {
		throw new Error(`No meta.json found in Pierre archive at ref ${ref}`)
	}

	return {
		clock: meta.clock,
		documentClock: meta.documentClock,
		tombstoneHistoryStartsAtClock: meta.tombstoneHistoryStartsAtClock,
		schema: meta.schema,
		tombstones,
		documents,
	}
}

/**
 * Stream a RoomSnapshot as JSON directly from a Pierre archive.
 * Avoids building the full snapshot in memory — meta and tombstones are small
 * and buffered, while record file data is written through as raw bytes.
 */
export async function streamSnapshotJsonFromPierre(
	repo: Repo,
	ref: string
): Promise<ReadableStream<Uint8Array>> {
	const reader = await openTarStream(repo, ref)

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			try {
				let meta: any = null
				let tombstonesRaw = '{}'
				const bufferedRecords: string[] = []
				let prefixWritten = false
				let firstRecord = true

				for await (const entry of readTarEntries(reader)) {
					if (isMetaJson(entry.name)) {
						meta = JSON.parse(entry.data)
					} else if (isTombstonesJson(entry.name)) {
						tombstonesRaw = entry.data
					} else if (isRecordFile(entry.name)) {
						if (!prefixWritten && meta) {
							emitPrefix(controller, meta, tombstonesRaw)
							prefixWritten = true
							for (const rec of bufferedRecords) {
								if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
								firstRecord = false
								controller.enqueue(TEXT_ENCODER.encode(rec))
							}
							bufferedRecords.length = 0
						}
						if (prefixWritten) {
							if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
							firstRecord = false
							controller.enqueue(TEXT_ENCODER.encode(entry.data))
						} else {
							bufferedRecords.push(entry.data)
						}
					}
				}

				if (!prefixWritten) {
					if (!meta) {
						controller.error(new Error(`No meta.json found in Pierre archive at ref ${ref}`))
						return
					}
					emitPrefix(controller, meta, tombstonesRaw)
					for (const rec of bufferedRecords) {
						if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
						firstRecord = false
						controller.enqueue(TEXT_ENCODER.encode(rec))
					}
				}

				controller.enqueue(TEXT_ENCODER.encode(']}'))
				controller.close()
			} catch (error) {
				controller.error(error)
			}
		},
	})
}

function emitPrefix(
	controller: ReadableStreamDefaultController<Uint8Array>,
	meta: any,
	tombstonesRaw: string
) {
	const prefix =
		`{"clock":${JSON.stringify(meta.clock)}` +
		`,"documentClock":${JSON.stringify(meta.documentClock)}` +
		`,"tombstoneHistoryStartsAtClock":${JSON.stringify(meta.tombstoneHistoryStartsAtClock)}` +
		`,"schema":${JSON.stringify(meta.schema)}` +
		`,"tombstones":${tombstonesRaw}` +
		`,"documents":[`
	controller.enqueue(TEXT_ENCODER.encode(prefix))
}

/**
 * Streaming tar entry reader backed by a single growable buffer.
 * Incoming stream chunks are appended in-place; the buffer compacts
 * (via copyWithin) only when space runs low, and grows only when
 * compaction isn't enough. File data is decoded to a string before
 * yielding, so the buffer is safe to reuse immediately — no slice needed.
 */
async function* readTarEntries(
	reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<{ name: string; data: string }> {
	let buf = new Uint8Array(65_536)
	let pos = 0 // start of unconsumed data
	let end = 0 // end of valid data
	let done = false

	function available() {
		return end - pos
	}

	async function ensure(needed: number) {
		while (available() < needed) {
			const result = await reader.read()
			if (result.done) {
				done = true
				return
			}
			const chunk = result.value
			if (end + chunk.length > buf.length) {
				// Compact first: shift unconsumed data to front
				if (pos > 0) {
					buf.copyWithin(0, pos, end)
					end -= pos
					pos = 0
				}
				// Grow if still not enough room
				if (end + chunk.length > buf.length) {
					const newBuf = new Uint8Array(Math.max(buf.length * 2, end + chunk.length))
					newBuf.set(buf.subarray(0, end))
					buf = newBuf
				}
			}
			buf.set(chunk, end)
			end += chunk.length
		}
	}

	while (true) {
		await ensure(TAR_BLOCK)
		if (done || available() < TAR_BLOCK) break

		// Two consecutive zero blocks = end of archive
		let allZero = true
		for (let i = pos; i < pos + TAR_BLOCK; i++) {
			if (buf[i] !== 0) {
				allZero = false
				break
			}
		}
		if (allZero) break

		// Read header fields directly from buffer (no copy)
		const h = pos
		const name = readString(buf, h, 100)
		const sizeOctal = readString(buf, h + 124, 12)
		const size = parseInt(sizeOctal, 8) || 0
		const typeFlag = buf[h + 156]
		const prefix = readString(buf, h + 345, 155)
		const fullName = prefix ? `${prefix}/${name}` : name
		pos += TAR_BLOCK

		const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

		if ((typeFlag === 0x30 || typeFlag === 0) && fullName && size > 0) {
			await ensure(paddedSize)
			if (done && available() < size) break
			const data = TEXT_DECODER.decode(buf.subarray(pos, pos + size))
			pos += paddedSize
			yield { name: fullName, data }
		} else if (paddedSize > 0) {
			await ensure(paddedSize)
			if (done && available() < paddedSize) break
			pos += paddedSize
		}
	}

	reader.releaseLock()
}

function readString(buf: Uint8Array, offset: number, length: number): string {
	let end = offset
	const limit = offset + length
	while (end < limit && buf[end] !== 0) end++
	return TEXT_DECODER.decode(buf.subarray(offset, end))
}
