// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Button } from "#ui/components/button.tsx";
import { Toast } from "#ui/components/toast.tsx";

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

test("dismisses after 15 seconds", async () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(
        <Toast tone="info" onDismiss={onDismiss}>
            Saved
        </Toast>,
    );

    await act(() => vi.advanceTimersByTime(14_999));
    // The toast must remain available for the full display duration.
    expect(onDismiss).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    // The shared timeout closes the owning toast state exactly once.
    expect(onDismiss).toHaveBeenCalledTimes(1);
});

test("dismisses on an outside pointer interaction but not an inside one", () => {
    const onDismiss = vi.fn();
    render(
        <Toast tone="success" onDismiss={onDismiss}>
            Uploaded
        </Toast>,
    );

    fireEvent.pointerDown(screen.getByRole("status"));
    // Interacting with toast content must leave it visible.
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    // Any pointer interaction elsewhere dismisses the transient feedback.
    expect(onDismiss).toHaveBeenCalledTimes(1);
});

test("renders an action that does not dismiss the toast", () => {
    const onDismiss = vi.fn();
    const onAction = vi.fn();
    render(
        <Toast
            tone="info"
            onDismiss={onDismiss}
            action={
                <Button type="button" onClick={onAction}>
                    Reload
                </Button>
            }
        >
            Changed
        </Toast>,
    );

    const action = screen.getByRole("button", { name: "Reload" });
    fireEvent.pointerDown(action);
    fireEvent.click(action);
    // The action is part of the toast, so using it runs it instead of closing the toast.
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
});
