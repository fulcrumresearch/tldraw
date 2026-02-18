import type { ParseResult } from 'mermaid'
import mermaid from 'mermaid'
import type { FlowDB } from 'mermaid/dist/diagrams/flowchart/flowDb.d.ts'
import type { FlowEdge, FlowSubGraph, FlowVertex } from 'mermaid/dist/diagrams/flowchart/types.js'
import type { SequenceDB } from 'mermaid/dist/diagrams/sequence/sequenceDb.d.ts'
import type { StateDB } from 'mermaid/dist/diagrams/state/stateDb.d.ts'
import { useEffect } from 'react'
import { useEditor, useToasts } from 'tldraw'
import { defineMessages, useMsg } from '../../tla/utils/i18n'
import { createMermaidFlowchart } from './utils/flowchart'
import { createMermaidSequenceDiagram } from './utils/sequenceDiagram'
import { createMermaidStateDiagram } from './utils/stateDiagram'

const messages = defineMessages({
	unsupportedTitle: { defaultMessage: 'Unsupported Mermaid diagram' },
	unsupportedDescription: { defaultMessage: 'Unsupported diagram, will generate SVG instead' },
})

export function SneakyMermaidHandler() {
	const editor = useEditor()
	const { addToast } = useToasts()
	const unsupportedTitle = useMsg(messages.unsupportedTitle)
	const unsupportedDescription = useMsg(messages.unsupportedDescription)

	useEffect(() => {
		editor.registerExternalContentHandler('text', async (content) => {
			try {
				const parseResult = (await mermaid.parse(content.text, {
					suppressErrors: true,
				})) as ParseResult
				const diagramResult = await mermaid.mermaidAPI.getDiagramFromText(content.text)

				const shapesBefore = new Set(editor.getCurrentPageShapeIds())

				switch (parseResult.diagramType) {
					case 'flowchart-v2': {
						const db = diagramResult.db as FlowDB
						const vertices = db.getVertices() as Map<string, FlowVertex>
						const edges = db.getEdges() as FlowEdge[]
						const direction = db.getDirection()
						const subGraphs = db.getSubGraphs() as FlowSubGraph[]
						createMermaidFlowchart(editor, vertices, edges, direction, subGraphs)
						break
					}
					case 'sequence': {
						const db = diagramResult.db as SequenceDB
						const actors = db.getActors()
						const actorKeys = db.getActorKeys()
						const msgs = db.getMessages()
						createMermaidSequenceDiagram(editor, actors, actorKeys, msgs)
						break
					}
					case 'state':
					case 'stateDiagram': {
						const db = diagramResult.db as StateDB
						const states = db.getStates()
						const relations = db.getRelations()
						const direction = db.getDirection()
						createMermaidStateDiagram(editor, states, relations, direction)
						break
					}
					default:
						addToast({
							id: 'unsupported-mermaid-diagram',
							title: unsupportedTitle,
							description: unsupportedDescription,
							severity: 'warning',
						})
						const { svg } = await mermaid.render(`mermaid-${Date.now()}`, content.text)
						editor.putExternalContent({
							type: 'svg-text',
							text: svg,
							point: content.point,
							sources: content.sources,
						})
						break
				}

				const newShapeIds = [...editor.getCurrentPageShapeIds()].filter(
					(id) => !shapesBefore.has(id)
				)
				if (newShapeIds.length) {
					editor.setSelectedShapes(newShapeIds)
				}
			} catch (e) {
				// not parsable. most likely not mermaid
				console.error(e)
			}

			editor.zoomToSelection()
		})
	}, [editor, addToast, unsupportedTitle, unsupportedDescription])

	return null
}
