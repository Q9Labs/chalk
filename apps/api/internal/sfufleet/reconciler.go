package sfufleet

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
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
	bootstrapLimit = 20 * time.Minute
	// Keep enough budget to run a newly created node through the lookahead.
	minimumNodeTime = Lookahead
	// MaxWindowNodes bounds a runaway plan, not normal demand; the rolling
	// node-hour budget is what bounds spend.
	MaxWindowNodes = 20
	// MaxBudgetNodeHours lets the budget cover every window node for 31 days.
	MaxBudgetNodeHours = MaxWindowNodes * 31 * 24
)

type Policy struct {
	Application     string
	Capacity        Capacity
	MonthlyNodeTime time.Duration
	// Retire stops provisioning but leaves routing and drain checks enabled.
	Retire bool
	// Standing, when set, discounts standing nodes that are draining or unreachable from StandingSlots.
	Standing StandingObserver
}

type Reconciler struct {
	store    Store
	provider Provider
	control  Control
	policy   Policy
	log      *slog.Logger
}

func NewReconciler(policy Policy, store Store, provider Provider, control Control) (*Reconciler, error) {
	capacity := policy.Capacity
	if policy.Application == "" || capacity.SlotsPerNode < 2 || capacity.SlotsPerNode > 5 ||
		capacity.StandingSlots < 0 || capacity.StandingSlots > 40 ||
		capacity.SpareSlots < 1 || capacity.SpareSlots > capacity.SlotsPerNode ||
		capacity.MaxNodes < 1 || capacity.MaxNodes > MaxWindowNodes ||
		policy.MonthlyNodeTime < minimumNodeTime || policy.MonthlyNodeTime > MaxBudgetNodeHours*time.Hour ||
		store == nil || provider == nil || control == nil {
		return nil, errors.New("invalid SFU window policy")
	}
	return &Reconciler{store: store, provider: provider, control: control, policy: policy, log: slog.Default()}, nil
}

type Result struct {
	Plan
	LiveSlots     int
	StandingSlots int
	// StandingUnavailable counts standing nodes left out of StandingSlots this round.
	StandingUnavailable int
	Serving             int
	Starting            int
	Draining            int
	Deleting            int
	Online              int
	BudgetLimited       bool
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
	state, err := r.store.Load(ctx, r.policy.Application, Lookahead, r.policy.Capacity.SlotsPerNode)
	if err != nil {
		return Result{}, fmt.Errorf("load SFU window demand and inventory: %w", err)
	}
	capacity, demand, unavailable := observeStanding(ctx, r.policy.Standing, r.policy.Capacity, state.Demand)
	result := Result{
		Plan:                PlanWindow(demand, capacity, state.ObservedAt, Lookahead),
		LiveSlots:           state.Demand.LiveSlots,
		StandingSlots:       capacity.StandingSlots,
		StandingUnavailable: unavailable,
	}
	result.BudgetLimited = state.NodeTime >= r.policy.MonthlyNodeTime
	if r.policy.Retire || result.BudgetLimited {
		result.TargetNodes = 0
	}
	observed, refresh, problems := r.observeInventory(ctx, state, &result)
	if refresh {
		return result, problems
	}
	problems = errors.Join(problems, r.addCapacity(ctx, state, &result))
	return result, errors.Join(problems, r.retireExcess(ctx, state, result, observed))
}

// observeInventory probes every serving node and returns what each answered.
func (r *Reconciler) observeInventory(ctx context.Context, state Snapshot, result *Result) (observed map[string]Health, refresh bool, problems error) {
	observed = make(map[string]Health, len(state.Nodes))
	for _, node := range state.Nodes {
		switch node.Phase {
		case Starting:
			result.Starting++
			problems = errors.Join(problems, r.advanceStart(ctx, node, state.ObservedAt))
		case Serving:
			result.Serving++
			health, found, err := r.observeNode(ctx, node)
			if err == nil && !found {
				// A confirmed absence needs no drain. Keep the existing Episode
				// binding intact so it can use the ordinary recovery path.
				return observed, true, errors.Join(problems, r.transition(ctx, node, Deleted))
			}
			if err == nil && health.Incompatible != "" {
				return observed, true, errors.Join(problems, r.drain(ctx, node, health.Incompatible, health))
			}
			if err == nil {
				observed[node.ID] = health
				if health.online() {
					result.Online++
				}
			}
			problems = errors.Join(problems, err)
		case Draining:
			result.Draining++
		case Deleting:
			result.Deleting++
			problems = errors.Join(problems, r.delete(ctx, node))
		}
	}
	return observed, false, problems
}

func (r *Reconciler) addCapacity(ctx context.Context, state Snapshot, result *Result) error {
	var problems error
	needed := result.TargetNodes - result.Online - result.Starting
	for _, node := range state.Nodes {
		if node.Phase != Draining {
			continue
		}
		reopened, err := r.advanceDrain(ctx, node, state.ObservedAt, needed > 0)
		problems = errors.Join(problems, err)
		if reopened {
			needed--
		}
	}
	// Create every node the plan is short in this pass, so a burst of Episodes boots its nodes together. Stop at the
	// first failed create rather than repeat a request the provider just refused.
	for nodes := len(state.Nodes); needed > 0 && nodes < r.policy.Capacity.MaxNodes; nodes++ {
		result.BudgetLimited = state.NodeTime+minimumNodeTime*time.Duration(nodes+1) > r.policy.MonthlyNodeTime
		if result.BudgetLimited {
			break
		}
		if err := r.create(ctx); err != nil {
			return errors.Join(problems, err)
		}
		needed--
		result.Starting++
	}
	return problems
}

func (r *Reconciler) retireExcess(ctx context.Context, state Snapshot, result Result, observed map[string]Health) error {
	// Keep booting nodes and tolerate host-guard fluctuations; don't drain
	// based on one missed probe while load still needs the healthy node.
	for i := len(state.Nodes) - 1; i >= 0; i-- {
		node := state.Nodes[i]
		if node.Phase != Serving || (!r.policy.Retire && state.ObservedAt.Sub(node.CreatedAt) < minimumUptime) {
			continue
		}
		if result.TargetNodes > 0 && (result.Serving <= result.TargetNodes || observed[node.ID].online() && result.Online <= result.TargetNodes) {
			continue
		}
		return r.drain(ctx, node, DrainExcess, observed[node.ID])
	}
	return nil
}

func (r *Reconciler) create(ctx context.Context) error {
	suffix, err := utilities.NewID()
	if err != nil {
		return err
	}
	id := mediaplane.WindowNodePrefix + suffix.String()
	if err := r.store.Reserve(ctx, r.policy.Application, id, r.policy.Capacity.MaxNodes); err != nil {
		return err
	}
	// DO has no idempotency key on create. Never send a second create for this
	// name, even if the first response timed out. A returned or observed
	// provider ID is confirmed by Inspect before the node is used. An
	// unresolved intent stays charged to the cap.
	providerID, pending, err := r.provider.Create(ctx, id)
	// Record the outcome even when the create used up the pass's deadline: a reservation left for a launch that was
	// never sent would hold a slot under MaxNodes and charge node time until an operator removed it.
	record, cancel := context.WithTimeout(context.WithoutCancel(ctx), journalTimeout)
	defer cancel()
	if !pending {
		return errors.Join(err, r.store.ForgetIntent(record, id))
	}
	if providerID > 0 {
		return errors.Join(err, r.store.Save(record, id, Starting, Node{ID: id, ProviderID: providerID, Phase: Starting}))
	}
	return err
}
