import { shareScopeId, type PresencePayload, type RoomSnapshot, type ShareScope } from '@overdeck/contracts';

/** The roster a viewer sees: the data owner first, then every snapshot participant; built field by field. */
export function presenceOf(
  snapshot: RoomSnapshot,
  scope: ShareScope,
  label: string,
  status: { agentWorking: boolean; queued: number } = { agentWorking: false, queued: 0 },
  controllerGithubId: number = snapshot.controllerGithubId,
): PresencePayload {
  const owner = snapshot.dataOwner;
  return {
    controllerGithubId,
    participants: [
      {
        githubId: owner.githubId,
        login: owner.login,
        avatarUrl: owner.avatarUrl,
        state: 'admitted',
        contributor: false,
        isHost: true,
      },
      ...snapshot.participants.map((participant) => ({
        githubId: participant.githubId,
        login: participant.login,
        avatarUrl: participant.avatarUrl,
        state: participant.state,
        contributor: participant.contributor,
        isHost: false,
      })),
    ],
    streams: [
      scope.kind === 'conversation'
        ? { streamId: shareScopeId(scope), label, kind: 'conversation', agentWorking: status.agentWorking, queued: status.queued }
        : { streamId: shareScopeId(scope), label, kind: scope.kind },
    ],
  };
}
