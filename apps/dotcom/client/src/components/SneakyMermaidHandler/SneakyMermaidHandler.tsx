import type { ParseResult } from 'mermaid'
import mermaid from 'mermaid'
import { useEffect } from 'react'
import { useEditor, useToasts } from 'tldraw'
import { defineMessages, useMsg } from '../../tla/utils/i18n'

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
				await mermaid.mermaidAPI.getDiagramFromText(content.text)

				switch (parseResult.diagramType) {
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
			} catch (e) {
				// not parsable. most likely not mermaid
				console.error(e)
			}
		})
	}, [editor, addToast, unsupportedTitle, unsupportedDescription])

	return null
}
