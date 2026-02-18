import { layout } from 'dagre-d3-es/src/dagre/index.js'
import { Graph } from 'dagre-d3-es/src/graphlib/index.js'
import type { StateStmt } from 'mermaid/dist/diagrams/state/stateDb.d.ts'
import { createShapeId, Editor, TLFrameShape, TLGeoShape, TLShapeId, toRichText } from 'tldraw'
import {
	FRAME_PADDING,
	FRAME_TOP_PADDING,
	HORIZONTAL_GRAPH_OPTIONS,
	VERTICAL_GRAPH_OPTIONS,
} from './constants'
import { mapStateTypeToGeo, mapStateTypeToSize } from './mappings'
import { createEdgesFromLayout } from './utils'

interface DiagramEdge {
	id1: string
	id2: string
	relationTitle?: string
}

interface FlatState {
	id: string
	type: string
	label: string
	parentCompound: string | null
}

interface FlatRelation {
	id1: string
	id2: string
	label?: string
}

function getEffectiveType(state: StateStmt): string {
	if (state.type && state.type !== 'default') return state.type
	if (/_start\d*$/.test(state.id)) return 'start'
	if (/_end\d*$/.test(state.id)) return 'end'
	return state.type || 'default'
}

function getStateLabel(state: StateStmt): string {
	if (state.descriptions && state.descriptions.length > 0) {
		return state.descriptions.join('\n')
	}
	if (state.description) return state.description
	const effectiveType = getEffectiveType(state)
	if (effectiveType === 'start' || effectiveType === 'end') return ''
	if (effectiveType === 'fork' || effectiveType === 'join') return ''
	return state.id
}

interface ParsedCompound {
	id: string
	label: string
	parentCompound: string | null
	childStates: FlatState[]
	childRelations: FlatRelation[]
}

function collectStatesAndRelations(
	states: Map<string, StateStmt>,
	relations: DiagramEdge[],
	parentCompound: string | null = null
): {
	topLevelStates: FlatState[]
	topLevelRelations: FlatRelation[]
	compounds: ParsedCompound[]
} {
	const topLevelStates: FlatState[] = []
	const topLevelRelations: FlatRelation[] = []
	const compounds: ParsedCompound[] = []

	for (const [id, state] of states) {
		if (state.doc && state.doc.length > 0) {
			const childStates: FlatState[] = []
			const childRelations: FlatRelation[] = []
			const nestedCompounds: ParsedCompound[] = []

			const childStatesMap = new Map<string, StateStmt>()
			const childDiagramEdges: DiagramEdge[] = []

			for (const stmt of state.doc) {
				if (stmt.stmt === 'state' || stmt.stmt === 'default') {
					const s = stmt as StateStmt
					childStatesMap.set(s.id, s)
				} else if (stmt.stmt === 'relation') {
					const rel = stmt as unknown as {
						state1: StateStmt
						state2: StateStmt
						description?: string
					}
					childStatesMap.set(rel.state1.id, rel.state1)
					childStatesMap.set(rel.state2.id, rel.state2)
					childDiagramEdges.push({
						id1: rel.state1.id,
						id2: rel.state2.id,
						relationTitle: rel.description,
					})
				}
			}

			const nested = collectStatesAndRelations(childStatesMap, childDiagramEdges, id)
			childStates.push(...nested.topLevelStates)
			childRelations.push(...nested.topLevelRelations)
			nestedCompounds.push(...nested.compounds)

			compounds.push({
				id,
				label: state.description || id,
				parentCompound,
				childStates,
				childRelations,
			})
			compounds.push(...nestedCompounds)

			topLevelStates.push({
				id,
				type: 'compound',
				label: state.description || id,
				parentCompound,
			})
		} else {
			const effectiveType = getEffectiveType(state)
			topLevelStates.push({
				id,
				type: effectiveType,
				label: getStateLabel(state),
				parentCompound,
			})
		}
	}

	for (const rel of relations) {
		topLevelRelations.push({
			id1: rel.id1,
			id2: rel.id2,
			label: rel.relationTitle,
		})
	}

	return { topLevelStates, topLevelRelations, compounds }
}

function runDagreLayout(
	states: FlatState[],
	relations: FlatRelation[],
	direction: string,
	compoundSizes: Map<string, { w: number; h: number }>
) {
	const isVertical = ['TB', 'BT'].includes(direction)
	const graph_options = isVertical ? VERTICAL_GRAPH_OPTIONS : HORIZONTAL_GRAPH_OPTIONS
	const g = new Graph({ multigraph: true })
		.setGraph({
			rankdir: direction,
			...graph_options,
		})
		.setDefaultEdgeLabel(() => ({}))

	const nodeIds = new Set<string>()
	for (const state of states) {
		const compSize = compoundSizes.get(state.id)
		if (compSize) {
			g.setNode(state.id, { width: compSize.w, height: compSize.h })
		} else {
			const size = mapStateTypeToSize(state.type)
			g.setNode(state.id, { width: size.w, height: size.h })
		}
		nodeIds.add(state.id)
	}

	for (const rel of relations) {
		if (nodeIds.has(rel.id1) && nodeIds.has(rel.id2)) {
			g.setEdge(rel.id1, rel.id2, {})
		}
	}

	layout(g, {})
	return g
}

export function createMermaidStateDiagram(
	editor: Editor,
	states: Map<string, StateStmt>,
	relations: DiagramEdge[],
	direction: string
) {
	direction = direction || 'TB'

	const { topLevelStates, topLevelRelations, compounds } = collectStatesAndRelations(
		states,
		relations
	)

	// Pass 1: lay out each compound's children to compute frame sizes.
	// Process in reverse (bottom-up) so innermost compounds get sized first.
	const compoundSizes = new Map<string, { w: number; h: number }>()
	const compoundLayouts = new Map<string, Graph>()

	const compoundsBottomUp = [...compounds].reverse()
	for (const compound of compoundsBottomUp) {
		if (compound.childStates.length === 0) continue

		const childG = runDagreLayout(
			compound.childStates,
			compound.childRelations,
			direction,
			compoundSizes
		)
		compoundLayouts.set(compound.id, childG)

		const { width, height } = childG.graph() as { width: number; height: number }
		compoundSizes.set(compound.id, {
			w: width + FRAME_PADDING * 2,
			h: height + FRAME_PADDING + FRAME_TOP_PADDING,
		})
	}

	// Pass 2: lay out the top-level graph using computed compound sizes
	const mainG = runDagreLayout(topLevelStates, topLevelRelations, direction, compoundSizes)

	const offset = editor.getViewportPageBounds().center
	const { width: graphWidth, height: graphHeight } = mainG.graph() as {
		width: number
		height: number
	}
	const halfW = graphWidth / 2
	const halfH = graphHeight / 2

	const stateShapeIds = new Map<string, TLShapeId>()
	const framePagePositions = new Map<string, { x: number; y: number }>()
	const compoundDepths = new Map<string, number>()

	// Create compound frames top-down so parent frames exist before children
	for (const compound of compounds) {
		const size = compoundSizes.get(compound.id)
		if (!size) continue

		let frameX: number
		let frameY: number
		let parentFrameId: TLShapeId | undefined

		if (!compound.parentCompound) {
			// Top-level compound: position from main layout
			const mainPos = mainG.node(compound.id)
			if (!mainPos) continue
			frameX = offset.x + mainPos.x - size.w / 2 - halfW
			frameY = offset.y + mainPos.y - size.h / 2 - halfH
		} else {
			// Nested compound: position from parent's sub-layout
			const parentLayout = compoundLayouts.get(compound.parentCompound)
			const parentPagePos = framePagePositions.get(compound.parentCompound)
			const parentSize = compoundSizes.get(compound.parentCompound)
			if (!parentLayout || !parentPagePos || !parentSize) continue

			const posInParent = parentLayout.node(compound.id)
			if (!posInParent) continue

			const { width: pGraphW, height: pGraphH } = parentLayout.graph() as {
				width: number
				height: number
			}
			const localX =
				FRAME_PADDING +
				(posInParent.x - size.w / 2) -
				pGraphW / 2 +
				(parentSize.w - FRAME_PADDING * 2) / 2
			const localY =
				FRAME_TOP_PADDING +
				(posInParent.y - size.h / 2) -
				pGraphH / 2 +
				(parentSize.h - FRAME_PADDING - FRAME_TOP_PADDING) / 2

			frameX = parentPagePos.x + localX
			frameY = parentPagePos.y + localY
			parentFrameId = stateShapeIds.get(compound.parentCompound)
		}

		framePagePositions.set(compound.id, { x: frameX, y: frameY })

		const depth = compound.parentCompound
			? (compoundDepths.get(compound.parentCompound) ?? 0) + 1
			: 0
		compoundDepths.set(compound.id, depth)

		const frameId = createShapeId()
		stateShapeIds.set(compound.id, frameId)

		editor.createShape<TLFrameShape>({
			id: frameId,
			type: 'frame',
			x: parentFrameId ? frameX - framePagePositions.get(compound.parentCompound!)!.x : frameX,
			y: parentFrameId ? frameY - framePagePositions.get(compound.parentCompound!)!.y : frameY,
			parentId: parentFrameId,
			props: {
				w: size.w,
				h: size.h,
				name: compound.label,
			},
		})

		// Create leaf children inside the frame (skip compound children -- they're handled above)
		const childG = compoundLayouts.get(compound.id)
		if (!childG) continue

		const { width: childGraphW, height: childGraphH } = childG.graph() as {
			width: number
			height: number
		}

		for (const childState of compound.childStates) {
			if (childState.type === 'compound') continue

			const childPos = childG.node(childState.id)
			if (!childPos) continue

			const childSize = mapStateTypeToSize(childState.type)
			const localX =
				FRAME_PADDING +
				(childPos.x - childSize.w / 2) -
				childGraphW / 2 +
				(size.w - FRAME_PADDING * 2) / 2
			const localY =
				FRAME_TOP_PADDING +
				(childPos.y - childSize.h / 2) -
				childGraphH / 2 +
				(size.h - FRAME_PADDING - FRAME_TOP_PADDING) / 2

			createStateShape(editor, childState, localX, localY, childSize, frameId, stateShapeIds)
		}
	}

	// Create non-compound shapes at the top level
	for (const state of topLevelStates) {
		if (state.type === 'compound') continue
		const pos = mainG.node(state.id)
		if (!pos) continue

		const size = mapStateTypeToSize(state.type)
		const pageX = offset.x + pos.x - size.w / 2 - halfW
		const pageY = offset.y + pos.y - size.h / 2 - halfH

		createStateShape(editor, state, pageX, pageY, size, undefined, stateShapeIds)
	}

	// Create arrows for top-level relations
	createEdgesFromLayout(
		editor,
		direction,
		topLevelRelations.map((r) => ({ start: r.id1, end: r.id2, label: r.label })),
		stateShapeIds,
		mainG
	)

	// Create arrows for compound internal relations
	for (const compound of compounds) {
		const childG = compoundLayouts.get(compound.id)
		if (!childG) continue

		createEdgesFromLayout(
			editor,
			direction,
			compound.childRelations.map((r) => ({ start: r.id1, end: r.id2, label: r.label })),
			stateShapeIds,
			childG
		)
	}
}

function createStateShape(
	editor: Editor,
	state: FlatState,
	x: number,
	y: number,
	size: { w: number; h: number },
	parentId: TLShapeId | undefined,
	shapeIds: Map<string, TLShapeId>
) {
	switch (state.type) {
		case 'start': {
			const shapeId = createShapeId()
			shapeIds.set(state.id, shapeId)
			editor.createShape<TLGeoShape>({
				id: shapeId,
				type: 'geo',
				x,
				y,
				parentId,
				props: {
					geo: 'ellipse',
					w: size.w,
					h: size.h,
					fill: 'solid',
					color: 'black',
				},
			})
			break
		}
		case 'end': {
			const outerSize = size.w
			const innerSize = outerSize * 0.6
			const outerId = createShapeId()
			const innerId = createShapeId()

			shapeIds.set(state.id, outerId)

			// double ellipse
			editor.createShape<TLGeoShape>({
				id: outerId,
				type: 'geo',
				x,
				y,
				parentId,
				props: {
					geo: 'ellipse',
					w: outerSize,
					h: outerSize,
					fill: 'none',
					color: 'black',
				},
			})
			editor.createShape<TLGeoShape>({
				id: innerId,
				type: 'geo',
				x: x + (outerSize - innerSize) / 2,
				y: y + (outerSize - innerSize) / 2,
				parentId,
				props: {
					geo: 'ellipse',
					w: innerSize,
					h: innerSize,
					fill: 'solid',
					color: 'black',
				},
			})
			editor.groupShapes([outerId, innerId])
			break
		}
		case 'fork':
		case 'join': {
			const shapeId = createShapeId()
			shapeIds.set(state.id, shapeId)
			editor.createShape<TLGeoShape>({
				id: shapeId,
				type: 'geo',
				x,
				y,
				parentId,
				props: {
					geo: 'rectangle',
					w: size.w,
					h: size.h,
					fill: 'solid',
					color: 'black',
				},
			})
			break
		}
		case 'choice': {
			const geo = mapStateTypeToGeo(state.type)
			const shapeId = createShapeId()
			shapeIds.set(state.id, shapeId)
			editor.createShape<TLGeoShape>({
				id: shapeId,
				type: 'geo',
				x,
				y,
				parentId,
				props: {
					geo,
					w: size.w,
					h: size.h,
				},
			})
			break
		}
		default: {
			const geo = mapStateTypeToGeo(state.type)
			const shapeId = createShapeId()
			shapeIds.set(state.id, shapeId)
			editor.createShape<TLGeoShape>({
				id: shapeId,
				type: 'geo',
				x,
				y,
				parentId,
				props: {
					geo,
					w: size.w,
					h: size.h,
					richText: state.label ? toRichText(state.label) : undefined,
					align: 'middle',
					verticalAlign: 'middle',
					size: 'm',
				},
			})
		}
	}
}
