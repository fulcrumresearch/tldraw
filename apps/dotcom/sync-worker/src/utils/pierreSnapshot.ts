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
		const name = entry.name
		const text = TEXT_DECODER.decode(entry.data)
		if (isMetaJson(name)) {
			meta = JSON.parse(text)
		} else if (isTombstonesJson(name)) {
			tombstones = JSON.parse(text)
		} else if (isRecordFile(name)) {
			const { state, lastChangedClock } = JSON.parse(text)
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
				const bufferedRecords: Uint8Array[] = []
				let prefixWritten = false
				let firstRecord = true

				for await (const entry of readTarEntries(reader)) {
					const name = entry.name
					if (isMetaJson(name)) {
						meta = JSON.parse(TEXT_DECODER.decode(entry.data))
					} else if (isTombstonesJson(name)) {
						tombstonesRaw = TEXT_DECODER.decode(entry.data)
					} else if (isRecordFile(name)) {
						if (!prefixWritten && meta) {
							emitPrefix(controller, meta, tombstonesRaw)
							prefixWritten = true
							for (const buf of bufferedRecords) {
								if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
								firstRecord = false
								controller.enqueue(buf)
							}
							bufferedRecords.length = 0
						}
						if (prefixWritten) {
							if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
							firstRecord = false
							controller.enqueue(entry.data)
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
					for (const buf of bufferedRecords) {
						if (!firstRecord) controller.enqueue(TEXT_ENCODER.encode(','))
						firstRecord = false
						controller.enqueue(buf)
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
 * Streaming tar entry reader. Reads from a ReadableStreamDefaultReader,
 * buffering only the minimum needed — one 512-byte header at a time plus
 * the current file's data. Yields regular file entries as they're parsed.
 */
async function* readTarEntries(
	reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<{ name: string; data: Uint8Array }> {
	let buf = new Uint8Array(0)
	let done = false

	async function pull(needed: number) {
		while (buf.length < needed) {
			const result = await reader.read()
			if (result.done) {
				done = true
				return
			}
			const merged = new Uint8Array(buf.length + result.value.length)
			merged.set(buf)
			merged.set(result.value, buf.length)
			buf = merged
		}
	}

	function consume(n: number): Uint8Array {
		const slice = buf.subarray(0, n)
		buf = buf.subarray(n)
		return slice
	}

	while (true) {
		await pull(TAR_BLOCK)
		if (done || buf.length < TAR_BLOCK) break

		const header = consume(TAR_BLOCK)

		// Two consecutive zero blocks = end of archive
		if (header.every((b) => b === 0)) break

		const name = readString(header, 0, 100)
		const sizeOctal = readString(header, 124, 12)
		const size = parseInt(sizeOctal, 8) || 0
		const typeFlag = header[156]

		// Handle UStar/PAX long name prefix
		const prefix = readString(header, 345, 155)
		const fullName = prefix ? `${prefix}/${name}` : name

		const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

		if ((typeFlag === 0x30 || typeFlag === 0) && fullName && size > 0) {
			await pull(paddedSize)
			if (done && buf.length < size) break
			const data = consume(paddedSize).subarray(0, size)
			yield { name: fullName, data }
		} else {
			// Skip non-regular entries (directories, symlinks, etc.)
			if (paddedSize > 0) {
				await pull(paddedSize)
				if (done && buf.length < paddedSize) break
				consume(paddedSize)
			}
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
