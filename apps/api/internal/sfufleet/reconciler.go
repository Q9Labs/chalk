package sfufleet

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/q9labs/chalk/apps/api/internal/mediaplane"
	"github.com/q9labs/chalk/apps/api/internal/utilities"
)

const (
	Lookahead      = 25 * time.Minute
	ReconcileEvery = 15 * time.Second
	// StartingEvery is the fastest pace, used while a node boots and when new demand wakes the controller.
	StartingEvery = 3 * time.Second
	// A pass makes one or two DigitalOcean requests per window node. Spacing passes this much per node keeps the
	// controller near one request a second, well under DigitalOcean's 5,000 an hour.
	passSpacingPerNode = 2 * time.Second
	// DemandChannel is the Postgres channel a new Episode bound to the Chalk SFU notifies, so the controller plans
	// within a second instead of at its next pass.
	DemandChannel  = "chalk_sfu_window_demand"
	journalTimeout = 5 * time.Second
	minimumUptime  = 5 * time.Minute
	// calmHold is how long the plan must hold without a window node, continuously, before that node drains. A
	// burst that needs it back within this time never sees it leave, so a drain cannot flap into a create.
	calmHold       = 10 * time.Minute
	bootstrapLimit = 20 * time.Minute
	// Keep enough budget to run a newly created node through the lookahead.
	minimumNodeTime = Lookahead
	// MaxWindowNodes bounds a runaway plan, not normal demand; the rolling
	// node-hour budget is what bounds spend.
	MaxWindowNodes = 20
	// MaxBudgetNodeHours lets the budget cover every window node for 31 days.
	MaxBudgetNodeHours = MaxWindowNodes * 31 * 24
)

// Capacity bounds the window fleet. NodeBudget is the packets/s a window node admits (node.json's size); a booting
// node counts at it until its /readyz answers.
type Capacity struct {
	MaxNodes   int
	NodeBudget int
}

type Policy struct {
	Application     string
	Capacity        Capacity
	MonthlyNodeTime time.Duration
	// Retire stops provisioning but leaves routing and drain checks enabled.
	Retire bool
	// Standing reads the static standing nodes' live headroom each pass.
	Standing StandingObserver
	// StandingRegions are the regions where the controller keeps one standing node serving at all times, replaced
	// blue/green when its build changes or it ages out (see keepStanding). Empty keeps none.
	StandingRegions []string
}

type Reconciler struct {
	store    Store
	provider Provider
	control  Control
	policy   Policy
	log      *slog.Logger
	// calmSince is when the plan last began to hold without a window node, zero while it needs every one.
	calmSince time.Time
	// answers is each window node's last answer, so the plan can tell a missed probe from a lost node.
	answers map[string]nodeAnswer
	// overdue is when each node past maxNodeLife was last reported, so the alarm repeats hourly, not every pass.
	overdue map[string]time.Time
}

func NewReconciler(policy Policy, store Store, provider Provider, control Control) (*Reconciler, error) {
	capacity := policy.Capacity
	if policy.Application == "" || policy.Standing == nil ||
		capacity.NodeBudget < defaultSizes[DefaultExpectedParticipants-1] ||
		capacity.MaxNodes < 1 || capacity.MaxNodes > MaxWindowNodes ||
		policy.MonthlyNodeTime < minimumNodeTime || policy.MonthlyNodeTime > MaxBudgetNodeHours*time.Hour ||
		store == nil || provider == nil || control == nil || !validStandingRegions(policy.StandingRegions) {
		return nil, errors.New("invalid SFU window policy")
	}
	return &Reconciler{store: store, provider: provider, control: control, policy: policy, log: slog.Default(),
		answers: map[string]nodeAnswer{}, overdue: map[string]time.Time{}}, nil
}

type Result struct {
	Plan
	// Standing counts the standing nodes and StandingAdmitting those that take new classes this pass.
	Standing          int
	StandingAdmitting int
	Serving           int
	Starting          int
	// StandingNodes counts the controller's standing nodes that serve, start or drain.
	StandingNodes int
	Draining      int
	Deleting      int
	Online        int
	BudgetLimited bool
}

// NextPass says how long after a pass starts to run the next: Spacing while a node boots, so it takes Episodes within
// seconds of its SFU answering, and ReconcileEvery otherwise.
func (r Result) NextPass() time.Duration {
	if r.Starting == 0 {
		return ReconcileEvery
	}
	return r.Spacing()
}

// Spacing is the shortest gap between pass starts, even when new demand wakes the controller: StartingEvery, growing
// with the fleet so DigitalOcean requests stay near one a second.
func (r Result) Spacing() time.Duration {
	nodes := r.Serving + r.Starting + r.Draining + r.Deleting
	return min(ReconcileEvery, max(StartingEvery, time.Duration(nodes)*passSpacingPerNode))
}

// Reconcile follows the recorder controller's shape: observe, reconcile the
// journal with the provider, add capacity, and then retire excess capacity.
// The caller holds the deployment's controller lease throughout.
func (r *Reconciler) Reconcile(ctx context.Context) (Result, error) {
	state, err := r.store.Load(ctx, r.policy.Application, Lookahead)
	if err != nil {
		return Result{}, fmt.Errorf("load SFU window demand and inventory: %w", err)
	}
	supply := r.policy.Standing.StandingSupply(ctx)
	var result Result
	for _, node := range supply {
		result.Standing++
		if node.Admitting {
			result.StandingAdmitting++
		}
	}
	observed, windows, refresh, problems := r.observeInventory(ctx, state, &result)
	if refresh {
		return result, problems
	}
	supply = append(supply, windows...)
	// Standing nodes go first, so the plan counts a standing node this pass starts and opens no demand node for it.
	started, err := r.keepStanding(ctx, state, observed)
	problems = errors.Join(problems, err)
	for range started {
		supply = append(supply, Supply{Budget: r.policy.Capacity.NodeBudget, Admitting: true})
		result.Starting++
		result.StandingNodes++
	}
	result.Plan = PlanPackets(state.Demand, supply, r.policy.Capacity.NodeBudget, state.ObservedAt, Lookahead)
	if result.NewNodes == 0 {
		result.Release = releasable(state.Demand, supply, r.policy.Capacity.NodeBudget, state.ObservedAt, Lookahead)
	}
	result.BudgetLimited = state.NodeTime >= r.policy.MonthlyNodeTime
	problems = errors.Join(problems, r.addCapacity(ctx, state, &result))
	problems = errors.Join(problems, r.retireExcess(ctx, state, result, observed))
	if err := r.store.RecordGrowth(ctx, r.policy.Application, state.ObservedAt, r.canGrow(state, result)); err != nil {
		problems = errors.Join(problems, fmt.Errorf("record SFU window growth: %w", err))
	}
	return result, problems
}

// observeInventory probes every serving node and returns what each answered, and each window node as plan supply: a
// booting node at the window budget, a serving node from its /readyz, and a draining one as serving its own classes.
func (r *Reconciler) observeInventory(ctx context.Context, state Snapshot, result *Result) (observed map[string]Health, supply []Supply, refresh bool, problems error) {
	observed = make(map[string]Health, len(state.Nodes))
	for id := range r.answers {
		if !slices.ContainsFunc(state.Nodes, func(node Node) bool { return node.ID == id }) {
			delete(r.answers, id)
		}
	}
	for id := range r.overdue {
		if !slices.ContainsFunc(state.Nodes, func(node Node) bool { return node.ID == id }) {
			delete(r.overdue, id)
		}
	}
	for _, node := range state.Nodes {
		// A standing node is never the plan's to release, so it counts as standing supply.
		window := Supply{Boot: NodeBoot{Node: node.ID}, Window: !node.Standing, CreatedAt: node.CreatedAt}
		if node.Standing {
			result.StandingNodes++
		}
		r.alarmOverdue(ctx, node, state.ObservedAt)
		switch node.Phase {
		case Starting:
			result.Starting++
			window.Budget, window.Admitting = r.policy.Capacity.NodeBudget, true
			supply = append(supply, window)
			problems = errors.Join(problems, r.advanceStart(ctx, node, state.ObservedAt))
		case Serving:
			result.Serving++
			health, found, err := r.observeNode(ctx, node, state.ObservedAt)
			r.remember(node.ID, health, err, state.ObservedAt)
			if err == nil && !found {
				// A confirmed absence needs no drain. Keep the existing Episode
				// binding intact so it can use the ordinary recovery path.
				return observed, nil, true, errors.Join(problems, r.transition(ctx, node, Deleted))
			}
			// A standing node keeps serving until its replacement does (keepStanding); a demand node drains at once.
			if err == nil && health.Incompatible != "" && !node.Standing {
				return observed, nil, true, errors.Join(problems, r.drain(ctx, node, health.Incompatible, health))
			}
			window.Boot.Incarnation, window.Answered = r.served(node.ID, state.ObservedAt)
			if err == nil {
				observed[node.ID] = health
				window.Boot.Incarnation, window.Budget, window.Reserved, window.Sizes = health.Incarnation, health.Budget, health.Reserved, health.Sizes
				window.Admitting = health.online()
				if health.online() {
					result.Online++
				}
			}
			supply = append(supply, window)
			problems = errors.Join(problems, err)
		case Draining:
			// A draining node is probed when its drain advances, after the plan; its last answer says
			// whether its classes are still served.
			result.Draining++
			window.Boot.Incarnation, window.Answered = r.served(node.ID, state.ObservedAt)
			supply = append(supply, window)
		case Deleting:
			result.Deleting++
			problems = errors.Join(problems, r.delete(ctx, node))
		}
	}
	return observed, supply, false, problems
}

func (r *Reconciler) addCapacity(ctx context.Context, state Snapshot, result *Result) error {
	var problems error
	needed := result.NewNodes
	if r.policy.Retire || result.BudgetLimited {
		needed = 0
	}
	for _, node := range state.Nodes {
		if node.Phase != Draining {
			continue
		}
		// A drained standing node was replaced, so demand opens a fresh node rather than reopen it.
		reopened, err := r.advanceDrain(ctx, node, state.ObservedAt, needed > 0 && !node.Standing)
		problems = errors.Join(problems, err)
		if reopened {
			needed--
		}
	}
	// Create every node the plan is short in this pass, so a burst of Episodes boots its nodes together. Stop at the
	// first failed create rather than repeat a request the provider just refused.
	for nodes := demandNodes(state.Nodes); needed > 0 && nodes < r.policy.Capacity.MaxNodes; nodes++ {
		result.BudgetLimited = state.NodeTime+minimumNodeTime*time.Duration(nodes+1) > r.policy.MonthlyNodeTime
		if result.BudgetLimited {
			break
		}
		if err := r.create(ctx, Node{}, r.policy.Capacity.MaxNodes); err != nil {
			return errors.Join(problems, err)
		}
		needed--
		result.Starting++
	}
	return problems
}

// retireExcess drains at most one window node a pass. Retiring, or out of budget, it drains the newest serving node
// (past its minimum uptime unless retiring). Otherwise it drains the plan's Release only after the plan has held
// without it for calmHold continuously, so load that comes and goes inside that time keeps the node.
func (r *Reconciler) retireExcess(ctx context.Context, state Snapshot, result Result, observed map[string]Health) error {
	// Only a spent budget drains: one too short for another node's minimum time only stops creates.
	if r.policy.Retire || state.NodeTime >= r.policy.MonthlyNodeTime {
		for i := len(state.Nodes) - 1; i >= 0; i-- {
			node := state.Nodes[i]
			if node.Phase == Serving && !node.Standing && (r.policy.Retire || state.ObservedAt.Sub(node.CreatedAt) >= minimumUptime) {
				return r.drain(ctx, node, DrainExcess, observed[node.ID])
			}
		}
		return nil
	}
	if result.Release == "" {
		r.calmSince = time.Time{}
		return nil
	}
	if r.calmSince.IsZero() {
		r.calmSince = state.ObservedAt
	}
	if state.ObservedAt.Sub(r.calmSince) < calmHold {
		return nil
	}
	r.calmSince = time.Time{}
	for _, node := range state.Nodes {
		if node.ID == result.Release && node.Phase == Serving && !node.Standing {
			return r.drain(ctx, node, DrainExcess, observed[node.ID])
		}
	}
	return nil
}

// demandNodes counts the live nodes that demand opened, the ones MaxNodes bounds.
func demandNodes(nodes []Node) int {
	count := 0
	for _, node := range nodes {
		if !node.Standing {
			count++
		}
	}
	return count
}

// create launches a node shaped like node (its Region and Standing; the ID is new) while fewer than maxNodes of its
// kind are live.
func (r *Reconciler) create(ctx context.Context, node Node, maxNodes int) error {
	suffix, err := utilities.NewID()
	if err != nil {
		return err
	}
	id := mediaplane.WindowNodePrefix + suffix.String()
	node.ID, node.Phase = id, Starting
	if err := r.store.Reserve(ctx, r.policy.Application, node, maxNodes); err != nil {
		return err
	}
	// DO has no idempotency key on create. Never send a second create for this
	// name, even if the first response timed out. A returned or observed
	// provider ID is confirmed by Inspect before the node is used. An
	// unresolved intent stays charged to the cap.
	providerID, pending, err := r.provider.Create(ctx, id, node.Region)
	// Record the outcome even when the create used up the pass's deadline: a reservation left for a launch that was
	// never sent would hold a slot under MaxNodes and charge node time until an operator removed it.
	record, cancel := context.WithTimeout(context.WithoutCancel(ctx), journalTimeout)
	defer cancel()
	if !pending {
		return errors.Join(err, r.store.ForgetIntent(record, id))
	}
	if providerID > 0 {
		node.ProviderID = providerID
		return errors.Join(err, r.store.Save(record, id, Starting, node))
	}
	return err
}
