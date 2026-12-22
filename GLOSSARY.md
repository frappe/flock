# FCV2 realtime service

Vocabulary for the independent realtime service and applications that consume it.

## Language

**Flock**:
The realtime platform: SFU, control app and server-side packages.
_Avoid_: Jetbridge

**Finch**:
The client SDK family that browsers and apps use to join Flock calls.
_Avoid_: Flock SDK, Jetbridge SDK

**Tern**:
Flock's TURN relay deployment.
_Avoid_: Jetbridge TURN

**Control**:
The Frappe site that owns Flock's durable authority and manages its nodes.
_Avoid_: Control plane server, gateway

**Media Node**:
A machine that runs a gateway and its mediasoup Workers, and carries the Media Sessions Control assigns to it.
_Avoid_: SFU server, Home Worker

**Tern Node**:
A machine that runs Tern for one or more Media Nodes.
_Avoid_: TURN server

**Node Draining**:
A node's state while it takes no new Media Sessions and keeps the ones it has until they end.
_Avoid_: Shutdown, retirement

**Project**:
An isolated collection of realtime resources with its own credentials and quotas.
_Avoid_: Suite site, billing account

**Room**:
A persistent conversation identity and its policy, independent of whether a call is active.
_Avoid_: Media session

**Media Session**:
One distinct incarnation of media activity within a Room, retaining its identity after it ends. A Room can have successive Media Sessions.
_Avoid_: Room, participant connection

**Subject**:
An application-asserted participant identity within a project, including a guest identity.
_Avoid_: Service account, verified human

**Participant Connection**:
One separately authorized live presence of a subject in a media session.
_Avoid_: Subject, media session

**Application Moderation**:
An application's decisions about who may join a conversation and what participants may do within it.
_Avoid_: Platform suspension, content inspection

**Service Enforcement**:
The realtime service's application of authorized access and media restrictions to active and future connections.
_Avoid_: UI state, application policy

**Platform Abuse Response**:
Actions by the service operator concerning misuse of a customer project or the service as a whole, including investigation and suspension.
_Avoid_: Room moderation

**Content Inspection**:
Examination of the substance of audio, video or messages to identify content subject to a policy.
_Avoid_: E2EE enforcement, traffic metadata

**Hosted Service**:
The realtime service operated by FCV2 for its customers.
_Avoid_: Suite Cloud, Suite site

**Self-hosted Service**:
The realtime service operated independently by its deployer.
_Avoid_: Customer application, SDK


**Receiver Demand**:
The media a Participant Connection currently requests within its authorization and room policy.
_Avoid_: Presence, publication authority

**Shared Stage**:
The common conversational selection used to present a room, before personal viewing choices.
_Avoid_: Personal pins, participant list

**Audio Selection**:
The bounded set of speakers chosen for a Participant Connection to hear at a given time.
_Avoid_: Open microphones, active publications

**Participant Roster**:
The current Participant Connections in a Media Session, independently of which media a receiver selects.
_Avoid_: Shared Stage, Receiver Demand

**Admission Reservation**:
A temporary claim on a Room's admission capacity while a Participant Connection is being authorized and attached.
_Avoid_: Grant, active presence

**Assignment Receipt**:
An execution owner's acknowledgement of Service Enforcement for its targeted Participant Connections after an Application Moderation command.
_Avoid_: Command acceptance, authority expiry

**Visible Set**:
The video publications a Participant Connection currently chooses to view, before personal pins.
_Avoid_: Participant Roster, open cameras

**Personal Pin**:
A Participant Connection's explicit choice to retain a video publication in its Receiver Demand independently of its Visible Set.
_Avoid_: Shared Stage, publication authority

**Layer Demand**:
The requested spatial and temporal quality of a video publication for a receiver.
_Avoid_: Delivered layer, capture quality

**Silent-Layer Fallback**:
A receiver's temporary use of a live lower simulcast encoding while its selected encoding is silent.

**Publication**:
An audio or video source offered by a Participant Connection in a Media Session.
_Avoid_: Receiver track, Participant Connection

**Publication Activation**:
One incarnation of a Publication, ending when that source closes or is replaced.
_Avoid_: Media Session, logical publication

**Publication Inventory**:
The offered Publications available to a participant, independently of which ones its Receiver Demand selects.
_Avoid_: Received tracks, Participant Roster

**Authority Renewal**:
The application of a fresh grant to an existing Participant Connection, retaining its identity and the media the grant still permits.
_Avoid_: Rejoin, Publication Activation

**Transport Lifecycle**:
The creation, use, replacement and disposal of a Participant Connection's send and receive transports.
_Avoid_: Participant Connection, Publication Activation

**Transport Slot**:
A distinct send or receive path belonging to a Participant Connection.
_Avoid_: Publication, Consumer

**Media Health**:
The observed delivery state of a Publication Activation or Consumer, assessed using media progress and evidence of expected activity.
_Avoid_: Signalling state, connection status

**Bounded Repair**:
A limited sequence of recovery attempts for an impaired media path. An exhausted path reports its outcome and keeps its attempt history.
_Avoid_: Authority Renewal, rejoin

**Counter Origin**:
The point and kind of observation that give a media-health measurement its meaning.
_Avoid_: Publication Activation, accepted usage

**Home Worker**:
The execution owner to which a Participant Connection's live media resources are assigned.
_Avoid_: Media Session, participant identity

**Execution Shard**:
One independently leased portion of a Media Session's execution.
_Avoid_: Room, Media Session


**Execution Cohort**:
Execution Shards that share one coordination authority for a Media Session.
_Avoid_: Execution Assignment generation, Home Worker

**Quarantine Receipt**:
An operator-authorized, append-only acknowledgement that preserves an invalid usage checkpoint as explicitly unprovable, zero-charge evidence so delivery can continue.
_Avoid_: Accepted usage, reconstructed usage

**Site identity**:
An operator-established stable installation UUID, independent of its current hostname.

**Environment identity**:
An explicit deployment identity within a site, separating production, staging and clones.
