// sm/no-failure-action (spec 21.6.3): Redux thunks that say a request started and never say it failed, their fixed
// twins, and look-alikes.
declare const api: { users(): Promise<string[]>; limits(): Promise<{ data?: number; error?: Error }> };
type Dispatch = (action: unknown) => unknown;
declare function fetchUsersRequest(): unknown;
declare function fetchUsersSuccess(users: string[]): unknown;
declare function fetchUsersFailure(error: unknown): unknown;
declare function setLoading(on: boolean): unknown;
declare function setUsers(users: string[]): unknown;

// flagged: REQUEST, the await, SUCCESS, and no way out of a failure
export function loadUsers() {
  return async (dispatch: Dispatch) => {
    dispatch({ type: 'USERS_REQUEST' });
    const users = await api.users();
    dispatch({ type: 'USERS_SUCCESS', users });
  };
}

// flagged: action creators, and a catch that only logs
export const loadUsersAgain = () => async (dispatch: Dispatch) => {
  dispatch(fetchUsersRequest());
  try {
    const users = await api.users();
    dispatch(fetchUsersSuccess(users));
  } catch (error) {
    console.error(error);
  }
};

// flagged: a loading flag kept in the store
export const refreshUsers = () => async (dispatch: Dispatch) => {
  dispatch(setLoading(true));
  const users = await api.users();
  dispatch(setUsers(users));
  dispatch(setLoading(false));
};

// clean: the fixed twin
export function loadUsersFixed() {
  return async (dispatch: Dispatch) => {
    dispatch({ type: 'USERS_REQUEST' });
    try {
      const users = await api.users();
      dispatch({ type: 'USERS_SUCCESS', users });
    } catch (error) {
      dispatch({ type: 'USERS_FAILURE', error });
    }
  };
}

// clean: the flag put back in `finally`
export const refreshUsersFixed = () => async (dispatch: Dispatch) => {
  dispatch(setLoading(true));
  try {
    dispatch(setUsers(await api.users()));
  } finally {
    dispatch(setLoading(false));
  }
};

// clean: the client answers with `{ error }`, and the thunk dispatches the failure by value
export const loadLimits = () => async (dispatch: Dispatch) => {
  dispatch({ type: 'LIMITS_REQUEST' });
  const { data, error } = await api.limits();
  if (error) {
    dispatch({ type: 'LIMITS_FAILED', error });
    return;
  }
  dispatch({ type: 'LIMITS_RECEIVED', data });
};

// clean: a `.catch` on the request that dispatches
export const loadUsersChained = () => async (dispatch: Dispatch) => {
  dispatch(fetchUsersRequest());
  const users = await api.users().catch((error) => { dispatch(fetchUsersFailure(error)); return null; });
  if (users) dispatch(fetchUsersSuccess(users));
};

// clean: nothing says a request started
export const loadQuietly = () => async (dispatch: Dispatch) => {
  const users = await api.users();
  dispatch(setUsers(users));
};
