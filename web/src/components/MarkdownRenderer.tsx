import type { MarkdownTextPrimitiveProps } from '@assistant-ui/react-markdown'
import type { NativeSessionIdentity } from '@/codex-native/session-key'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { TextMessagePartProvider } from '@assistant-ui/react'
import { Children, isValidElement, useMemo, type ComponentPropsWithoutRef, type ComponentType } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import {
    MARKDOWN_PLUGINS,
    MARKDOWN_PLUGINS_STANDALONE,
    MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS,
    MARKDOWN_PLUGINS_WITH_BREAKS,
    MARKDOWN_PLUGINS_WITH_VISUALIZATIONS,
    MARKDOWN_PLUGINS_WITH_BREAKS_AND_VISUALIZATIONS,
    MARKDOWN_REHYPE_PLUGINS,
    MARKDOWN_COMPONENTS_BY_LANGUAGE,
    MARKDOWN_CLASSNAME,
    defaultComponents,
    assistantMediaComponents,
    visualizationComponents,
    denyOnlyTransform,
    MarkdownFileBaseContext,
    UriConfirmProvider,
    type MarkdownFileSearch,
} from '@/components/assistant-ui/markdown-text'
import { SyntaxHighlighter } from '@/components/assistant-ui/shiki-highlighter'
import type { CodeHeaderProps, SyntaxHighlighterProps } from '@assistant-ui/react-markdown'
import { cn } from '@/lib/utils'
import { DirectiveChip } from '@/components/AssistantChat/messages/DirectiveChip'
import { remarkNativeSkillLinks } from '@/lib/remark-native-skill-links'

interface MarkdownRendererProps {
    content: string
    components?: MarkdownTextPrimitiveProps['components']
    className?: string
    preserveSingleLineBreaks?: boolean
    defer?: MarkdownTextPrimitiveProps['defer']
    inlineMedia?: boolean
    inlineVisualizations?: boolean
    nativeSkillLinks?: boolean
    /** Render outside assistant-ui thread context (file pane, fixtures). */
    standalone?: boolean
    /** Standalone only: session file the content came from, for relative links/images. */
    sessionId?: string
    filePath?: string
    workspacePath?: string | null
    native?: NativeSessionIdentity | null
    homeDir?: string
    fileSearch?: MarkdownFileSearch
}

const nativeSkillComponents = {
    'hapi-native-skill': ({ title }: { title?: string }) => title ? <DirectiveChip value={title} /> : null,
}

function StandaloneCode(props: ComponentPropsWithoutRef<'code'>) {
    const Code = defaultComponents.code!
    return <Code {...props} />
}

function StandalonePre(props: ComponentPropsWithoutRef<'pre'>) {
    const child = Children.toArray(props.children)[0]
    if (!isValidElement<ComponentPropsWithoutRef<'code'>>(child)) {
        const Pre = defaultComponents.pre!
        return <Pre {...props} />
    }

    const className = String(child.props.className ?? '')
    const language = /language-(\w+)/.exec(className)?.[1] ?? 'unknown'
    const code = String(child.props.children ?? '').replace(/\n$/, '')
    const Highlighter: ComponentType<SyntaxHighlighterProps> =
        MARKDOWN_COMPONENTS_BY_LANGUAGE[language as keyof typeof MARKDOWN_COMPONENTS_BY_LANGUAGE]?.SyntaxHighlighter
        ?? SyntaxHighlighter
    const CodeHeader = defaultComponents.CodeHeader as ComponentType<CodeHeaderProps>
    const Pre = defaultComponents.pre!
    const Code = defaultComponents.code!

    return (
        <>
            <CodeHeader language={language} code={code} />
            <Highlighter language={language} code={code} components={{ Pre, Code }} />
        </>
    )
}

function StandaloneMarkdownContent(props: MarkdownRendererProps) {
    const mergedComponents = props.components
        ? { ...defaultComponents, ...props.components }
        : defaultComponents

    const {
        pre: _pre,
        code: _code,
        SyntaxHighlighter: _sh,
        CodeHeader: _header,
        ...componentsRest
    } = mergedComponents as typeof mergedComponents & Record<string, unknown>

    const components = useMemo<Components>(() => ({
        ...(componentsRest as Components),
        pre: StandalonePre,
        code: StandaloneCode,
    }), [componentsRest])

    const fileBase = useMemo(
        () => props.sessionId && props.filePath
            ? {
                sessionId: props.sessionId,
                filePath: props.filePath,
                workspacePath: props.workspacePath ?? null,
                native: props.native,
                homeDir: props.homeDir,
                fileSearch: props.fileSearch ?? {},
            }
            : null,
        [props.sessionId, props.filePath, props.workspacePath, props.fileSearch, props.native, props.homeDir]
    )

    return (
        <MarkdownFileBaseContext.Provider value={fileBase}>
            <UriConfirmProvider>
                <div className={cn(MARKDOWN_CLASSNAME, props.className)}>
                    <ReactMarkdown
                        remarkPlugins={props.preserveSingleLineBreaks ? MARKDOWN_PLUGINS_STANDALONE_WITH_BREAKS : MARKDOWN_PLUGINS_STANDALONE}
                        rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                        components={components}
                        urlTransform={denyOnlyTransform}
                    >
                        {props.content}
                    </ReactMarkdown>
                </div>
            </UriConfirmProvider>
        </MarkdownFileBaseContext.Provider>
    )
}

function MarkdownContent(props: MarkdownRendererProps) {
    const baseComponents = props.inlineMedia ? assistantMediaComponents : defaultComponents
    const mergedComponents = props.components || props.inlineVisualizations || props.nativeSkillLinks
        ? { ...baseComponents,
            ...(props.inlineVisualizations ? visualizationComponents : {}),
            ...(props.nativeSkillLinks ? nativeSkillComponents : {}),
            ...props.components,
        }
        : baseComponents
    const basePlugins = props.inlineVisualizations
        ? props.preserveSingleLineBreaks ? MARKDOWN_PLUGINS_WITH_BREAKS_AND_VISUALIZATIONS : MARKDOWN_PLUGINS_WITH_VISUALIZATIONS
        : props.preserveSingleLineBreaks ? MARKDOWN_PLUGINS_WITH_BREAKS : MARKDOWN_PLUGINS
    const remarkPlugins = useMemo(() => props.nativeSkillLinks ? [...basePlugins, remarkNativeSkillLinks] : basePlugins,
        [basePlugins, props.nativeSkillLinks])

    return (
        <UriConfirmProvider>
            <TextMessagePartProvider text={props.content}>
                <MarkdownTextPrimitive
                    defer={props.defer}
                    remarkPlugins={remarkPlugins}
                    rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
                    components={mergedComponents}
                    componentsByLanguage={MARKDOWN_COMPONENTS_BY_LANGUAGE}
                    urlTransform={denyOnlyTransform}
                    className={cn(MARKDOWN_CLASSNAME, props.className)}
                />
            </TextMessagePartProvider>
        </UriConfirmProvider>
    )
}

export function MarkdownRenderer(props: MarkdownRendererProps) {
    if (props.standalone) {
        return <StandaloneMarkdownContent {...props} />
    }
    return <MarkdownContent {...props} />
}
