import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import form from '../../shared/ModalForm.module.css'
import { connectGithubIssues, issueTrackerQueryKey } from './projectIssuesApi'

/**
 * Shown for a project that has only an issue prefix (PAN-6887). Its issues can
 * be in Linear or on GitHub, so nothing changes until a person presses the button.
 */
export function ConnectTrackerNotice({ projectKey, projectName, githubRepo }: { projectKey: string; projectName: string; githubRepo: string }) {
  const queryClient = useQueryClient()
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)

  const connect = async () => {
    setPending(true)
    setProblem(null)
    const result = await connectGithubIssues(projectKey, githubRepo)
    setPending(false)
    if (result.kind === 'connected') {
      queryClient.setQueryData(issueTrackerQueryKey(projectKey), result.view)
      void queryClient.invalidateQueries({ queryKey: ['registered-projects'] })
      void queryClient.invalidateQueries({ queryKey: ['command-deck-projects'] })
      void queryClient.invalidateQueries({ queryKey: ['project-pipeline-membership', projectKey] })
      return
    }
    if (result.kind === 'changed') {
      setProblem('The project changed. Check the repository and try again.')
      void queryClient.invalidateQueries({ queryKey: issueTrackerQueryKey(projectKey) })
      return
    }
    setProblem('Could not connect the repository. Try again.')
  }

  return (
    <div className={`${form.notice} mb-3`}>
      <p>No tracker is connected to {projectName}. If its issues are in Linear, add them there instead of using this button.</p>
      <button type="button" className={form.button} disabled={pending} onClick={() => void connect()}>
        Use GitHub Issues in {githubRepo}
      </button>
      {problem && <p role="alert" className={form.error}>{problem}</p>}
    </div>
  )
}
