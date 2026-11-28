import { AgentActivityRow } from '@/components/AgentActivityRow'
import { GlobeIcon } from '@/components/ToolCard/icons'

export function BrowserCompletion({ title, className }: { title: string; className?: string }) {
    return (
        <AgentActivityRow className={className} icon={<GlobeIcon className="size-3.5" />}>
            <span>{title}</span>
        </AgentActivityRow>
    )
}
