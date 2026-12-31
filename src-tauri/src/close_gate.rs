use std::sync::{Mutex, MutexGuard, PoisonError};

/// Decides who answers a request to close the app.
///
/// The page owns the policy: it knows the running environments and the hide-to-tray setting. The shell only
/// has to notice when nobody is there to apply it, because a page that is still loading or has stopped
/// responding must not make the app impossible to close.
#[derive(Default)]
pub struct CloseGate {
    state: Mutex<CloseGateState>,
}

#[derive(Default)]
struct CloseGateState {
    page_listening: bool,
    /// The request the page has not acknowledged yet.
    pending: Option<u64>,
    /// The shell itself is asking whether to quit.
    prompting: bool,
    last_request: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseDecision {
    /// Forward the request to the page, then call [`CloseGate::expire`] with this id after a while.
    AskPage(u64),
    /// An earlier request is still on its way to the page.
    Wait,
    Exit,
}

impl CloseGate {
    pub fn request(&self) -> CloseDecision {
        let mut state = self.lock();
        // Closing again while the shell's own question is open is an answer to it. It also covers a
        // question that could not be displayed.
        if !state.page_listening || state.prompting {
            return CloseDecision::Exit;
        }
        if state.pending.is_some() {
            return CloseDecision::Wait;
        }
        state.last_request += 1;
        state.pending = Some(state.last_request);
        CloseDecision::AskPage(state.last_request)
    }

    pub fn set_page_listening(&self, listening: bool) {
        let mut state = self.lock();
        state.page_listening = listening;
        state.pending = None;
    }

    pub fn acknowledge(&self) {
        self.lock().pending = None;
    }

    /// Returns whether the page left this request unanswered, in which case the shell has to ask.
    pub fn expire(&self, request: u64) -> bool {
        let mut state = self.lock();
        if state.pending != Some(request) {
            return false;
        }
        state.pending = None;
        state.prompting = true;
        true
    }

    pub fn prompt_closed(&self) {
        self.lock().prompting = false;
    }

    fn lock(&self) -> MutexGuard<'_, CloseGateState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listening_gate() -> CloseGate {
        let gate = CloseGate::default();
        gate.set_page_listening(true);
        gate
    }

    #[test]
    fn the_app_closes_directly_until_a_page_listens() {
        let gate = CloseGate::default();
        assert_eq!(gate.request(), CloseDecision::Exit);
        gate.set_page_listening(true);
        assert!(matches!(gate.request(), CloseDecision::AskPage(_)));
        gate.set_page_listening(false);
        assert_eq!(gate.request(), CloseDecision::Exit);
    }

    #[test]
    fn an_acknowledged_request_never_expires_and_the_next_one_is_asked_again() {
        let gate = listening_gate();
        let CloseDecision::AskPage(first) = gate.request() else {
            panic!("a listening page is asked first");
        };
        assert_eq!(gate.request(), CloseDecision::Wait);
        gate.acknowledge();
        assert!(!gate.expire(first));

        let CloseDecision::AskPage(second) = gate.request() else {
            panic!("the page is asked again after it answered");
        };
        // The first request's timer must not count against the second request.
        assert_ne!(first, second);
        assert!(!gate.expire(first));
        assert!(gate.expire(second));
    }

    #[test]
    fn a_hung_page_leads_to_a_prompt_that_a_second_close_overrides() {
        let gate = listening_gate();
        let CloseDecision::AskPage(request) = gate.request() else {
            panic!("a listening page is asked first");
        };
        assert!(gate.expire(request));
        assert_eq!(gate.request(), CloseDecision::Exit);

        gate.prompt_closed();
        assert!(matches!(gate.request(), CloseDecision::AskPage(_)));
    }
}
