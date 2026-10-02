from collections import Counter

import pytest

import coverage_optimizer as optimizer
from test_coverage_optimizer import base_payload, build_clients, build_commercials


@pytest.mark.parametrize('mode', ['recovery_coverage', 'sales_coverage'])
def test_candidate_scores_cached_per_client_keep_every_feasible_assignment(monkeypatch, mode):
    clients = build_clients(3, allowed_codes=['C001', 'C002'], deadline='2026-08-04')
    for index, client in enumerate(clients):
        client.update({
            'recovery_data_known': True,
            'recovery_priority_score': 30 + index,
            'recovery_days_past_due': 10 + index,
            'recovery_expected_collection_amount': 50.123 + index,
            'purchase_prediction_known': True,
            'purchase_prediction_score': 80 + index,
            'expected_order_value': 60 + index,
        })
    payload = base_payload(clients, build_commercials(count=2, days=3), planning_days=3, planning_mode=mode)
    context = optimizer.build_coverage_optimization_context(payload)
    # The uncached path remains an independent reference for every candidate score.
    expected = optimizer.build_candidate_planning_context(
        context.payload, context.slots, context.mandatory_clients, context.feasible_slots_by_client,
    )
    calls = Counter()
    original = optimizer._build_client_static_priority

    def counted_static_priority(payload, client):
        calls[client.client_id] += 1
        return original(payload, client)

    monkeypatch.setattr(optimizer, '_build_client_static_priority', counted_static_priority)
    actual = optimizer.build_candidate_planning_context(
        context.payload, context.slots, context.mandatory_clients,
        context.feasible_slots_by_client, context=context,
    )
    assert actual.candidate_records == expected.candidate_records
    assert actual.candidate_records_count == 12
    assert set(calls.values()) == {1}
    assert len(calls) == 3
    # Slot-specific bonuses/reasons must not leak into the cached client data.
    for record in actual.candidate_records:
        habitual = record['commercial_code'] == 'C001'
        assert record['priority_breakdown']['habitual_commercial_bonus'] == int(habitual)
        assert ('habitual_commercial' in record['priority_reasons']) == habitual


@pytest.mark.skipif(optimizer.cp_model is None, reason='OR-Tools unavailable')
@pytest.mark.parametrize('mode,override,expected', [
    ('recovery_coverage', None, 8.0),
    ('recovery_coverage', 12, 12.0),
    ('sales_coverage', None, 30.0),
])
def test_search_budget_and_recovery_seed(monkeypatch, mode, override, expected):
    payload = base_payload(
        build_clients(3, allowed_codes=['C001']),
        build_commercials(count=1, days=2, max_visits=2),
        planning_days=2, planning_mode=mode,
    )
    if override is not None:
        payload['max_solver_seconds'] = override
    observed = []
    original_solve = optimizer.cp_model.CpSolver.Solve

    def capture_solve(solver, model, *args, **kwargs):
        proto = model.Proto()
        observed.append((solver.parameters.max_time_in_seconds, len(proto.solution_hint.vars)))
        return original_solve(solver, model, *args, **kwargs)

    monkeypatch.setattr(optimizer.cp_model.CpSolver, 'Solve', capture_solve)
    result = optimizer.solve_coverage_plan(payload)
    assert result['status'] == 'success'
    assert result['summary']['unique_clients_covered'] == 3
    assert observed[0][0] == expected
    assert (observed[0][1] > 0) == (mode == 'recovery_coverage')


@pytest.mark.skipif(optimizer.cp_model is None, reason='OR-Tools unavailable')
def test_search_timeout_reuses_initial_plan_without_losing_clients(monkeypatch):
    payload = base_payload(
        build_clients(4, allowed_codes=['C001']),
        build_commercials(count=1, days=2, max_visits=2), planning_days=2,
    )
    monkeypatch.setenv('COVERAGE_PERF_DEBUG', 'true')
    original_solve = optimizer.cp_model.CpSolver.Solve
    original_greedy = optimizer.solve_greedy_capacity_plan
    greedy_calls = []

    def forced_timeout(solver, model, *args, **kwargs):
        original_solve(solver, model, *args, **kwargs)
        return optimizer.cp_model.UNKNOWN

    def counted_greedy(*args, **kwargs):
        greedy_calls.append(1)
        return original_greedy(*args, **kwargs)

    monkeypatch.setattr(optimizer.cp_model.CpSolver, 'Solve', forced_timeout)
    monkeypatch.setattr(optimizer, 'solve_greedy_capacity_plan', counted_greedy)
    result = optimizer.solve_coverage_plan(payload)
    assert result['status'] == 'success'
    assert result['summary']['unique_clients_covered'] == 4
    assert result['summary']['duplicate_clients_count'] == 0
    assert all(block['clients_count'] <= 2 for block in result['blocks'])
    assert result['meta']['solver_selection']['cp_sat_status'] == 'UNKNOWN'
    assert len(greedy_calls) == 1


@pytest.mark.skipif(optimizer.cp_model is None, reason='OR-Tools unavailable')
def test_collection_second_phase_timeout_keeps_first_feasible_solution(monkeypatch):
    clients = build_clients(3, allowed_codes=['C001'])
    for client in clients:
        client['recovery_expected_collection_amount'] = 60
        client['recovery_data_known'] = True
    payload = base_payload(clients, build_commercials(count=1, days=2, max_visits=2), planning_days=2)
    payload['target_collection_amount'] = 100
    original_solve = optimizer.cp_model.CpSolver.Solve
    budgets = []

    def timeout_second_phase(solver, model, *args, **kwargs):
        budgets.append(solver.parameters.max_time_in_seconds)
        status = original_solve(solver, model, *args, **kwargs)
        return optimizer.cp_model.UNKNOWN if len(budgets) == 2 else status

    monkeypatch.setattr(optimizer.cp_model.CpSolver, 'Solve', timeout_second_phase)
    result = optimizer.solve_coverage_plan(payload)
    assert result['status'] == 'success'
    assert len(budgets) == 2
    assert 0 < budgets[1] <= budgets[0] == 8.0
    assert result['summary']['duplicate_clients_count'] == 0
    assert sum(block['expected_collection_total'] for block in result['blocks']) >= 100


@pytest.mark.skipif(optimizer.cp_model is None, reason='OR-Tools unavailable')
def test_normal_generation_skips_large_diagnostic_fingerprint(monkeypatch):
    monkeypatch.delenv('COVERAGE_PERF_DEBUG', raising=False)
    monkeypatch.setenv('COVERAGE_PERF_TIMINGS', 'true')
    payload = base_payload(
        build_clients(3, allowed_codes=['C001']),
        build_commercials(count=1, days=2, max_visits=2), planning_days=2,
    )

    def unexpected_fingerprint(*args, **kwargs):
        pytest.fail('Diagnostic model snapshot should not be built for normal generation')

    monkeypatch.setattr(optimizer, 'compute_coverage_model_fingerprint', unexpected_fingerprint)
    result = optimizer.solve_coverage_plan(payload)
    assert result['status'] == 'success'
    stages = {entry['stage'] for entry in result['meta']['performance']['stages']}
    assert {'python_solver_initial_plan', 'python_solver_initial_hint', 'python_solver_cp_sat_solve'} <= stages


@pytest.mark.skipif(optimizer.cp_model is None, reason='OR-Tools unavailable')
def test_incomplete_search_cannot_replace_better_valid_initial_coverage(monkeypatch):
    payload = base_payload(
        build_clients(4, allowed_codes=['C001']),
        build_commercials(count=1, days=2, max_visits=2), planning_days=2,
    )
    monkeypatch.setenv('COVERAGE_PERF_DEBUG', 'true')
    original_solve = optimizer.cp_model.CpSolver.Solve

    def incomplete_search(solver, model, *args, **kwargs):
        # Simulate a feasible incumbent that still leaves one client unassigned.
        for index, variable in enumerate(model.Proto().variables):
            if variable.name == 'unassigned_client_1':
                model.Add(model.GetBoolVarFromProtoIndex(index) == 1)
                break
        return original_solve(solver, model, *args, **kwargs)

    monkeypatch.setattr(optimizer.cp_model.CpSolver, 'Solve', incomplete_search)
    result = optimizer.solve_coverage_plan(payload)
    assert result['status'] == 'success'
    assert result['summary']['unique_clients_covered'] == 4
    assert result['summary']['missing_clients_count'] == 0
    assert result['meta']['solver_selection']['selection_reason'] == 'initial_plan_has_better_coverage'

def test_recovery_output_keeps_balance_millimes():
    clients = build_clients(1, allowed_codes=['C001'])
    clients[0].update({'recovery_total_balance': 100.005, 'recovery_due_amount': 50.001, 'encours_credit': 50.001,
                       'recovery_data_known': True, 'recovery_days_past_due': 5, 'recovery_expected_collection_amount': 10})
    result = optimizer.solve_coverage_plan(base_payload(
        clients, build_commercials(count=1, days=1, max_visits=2),
        planning_days=1, planning_mode='recovery_coverage',
    ))
    assert result['status'] == 'success'
    row = result['blocks'][0]['clients'][0]
    assert row['recovery_total_balance'] == 100.005
    assert row['recovery_due_amount'] == 50.001
    assert result['blocks'][0]['overdue_balance_total'] == 50.001
