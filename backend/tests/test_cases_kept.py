"""The check that no recorded case moved but those named as changed on purpose."""

from .cases_kept import CHANGED_ON_PURPOSE, judge

A, B, C = ("x.json", "fn", "a"), ("x.json", "fn", "b"), ("x.json", "fn", "c")


def test_a_case_named_and_changed_is_changed_on_purpose():
    assert judge([A, B], {A}, {A: "why"}) == ([A], [], [])


def test_a_case_changed_that_is_not_named_is_wrong():
    assert judge([A, B], {A, B}, {A: "why"}) == ([A], [B], [])


def test_a_case_named_that_was_kept_is_wrong():
    assert judge([A, B], set(), {A: "why"}) == ([], [], [A])


def test_a_case_named_that_the_commit_does_not_have_is_neither():
    assert judge([A], set(), {C: "why"}) == ([], [], [])


def test_each_case_named_says_why():
    assert all(isinstance(why, str) and why for why in CHANGED_ON_PURPOSE.values())
