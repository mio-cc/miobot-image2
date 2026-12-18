import { defineStore } from 'pinia';
import { ref } from 'vue';
import client, { errorMessage } from '../api/client';

/**
 * 会话。token 由后端从面板密码派生（derivePanelToken），改密码即失效。
 * 登出清除本地 token 和 v2 服务给画布使用的 HttpOnly 会话 Cookie。
 */
export const useAuthStore = defineStore('auth', () => {
    const token = ref(localStorage.getItem('miobot_token') || '');
    const isAuthenticated = ref(false);
    const loginError = ref('');
    /** 后端认为仍是默认密码时置位，设置页会显红条。由 config store 在每次拿到 auth 快照时更新。 */
    const usingDefaultPassword = ref(false);

    type LogoutResult =
        | { ok: true; status: 'cleared' | 'legacy' | 'unavailable' }
        | { ok: false; status: 'error'; error: string };

    function setToken(value: string) {
        token.value = value;
        if (value) localStorage.setItem('miobot_token', value);
        else localStorage.removeItem('miobot_token');
    }

    async function login(password: string) {
        loginError.value = '';
        try {
            const res = await client.post('/login', { password });
            const next = res.data?.auth?.token;
            if (!next) {
                loginError.value = '登录响应缺少会话令牌';
                return false;
            }
            setToken(next);
            // 注意：这里**不**置 isAuthenticated。
            // 一置位登录页立刻被卸载，随后的 emit('success') 就可能发不出去，
            // 结果是拿到了会话却没人去加载配置，界面停在一个空壳上。
            // 「已登录」的定义是"有会话且配置已加载"，由 App 在加载成功后置位。
            return true;
        } catch (error: any) {
            loginError.value = errorMessage(error, '登录失败');
            return false;
        }
    }

    async function logout(): Promise<LogoutResult> {
        // 先清本地状态。旧版服务没有 /api/logout，网络异常也不能阻止用户回到登录页。
        clearLocalSession();
        loginError.value = '';

        const result = await clearServerCookie();
        if (!result.ok) loginError.value = result.error;
        return result;
    }

    function sessionExpired(reason: string) {
        clearServerCookie();
        clearLocalSession();
        loginError.value = reason;
    }

    function clearLocalSession() {
        setToken('');
        isAuthenticated.value = false;
        usingDefaultPassword.value = false;
    }

    async function clearServerCookie(): Promise<LogoutResult> {
        try {
            const response = await fetch(window.location.origin + '/api/logout', {
                method: 'POST',
                credentials: 'same-origin',
            });

            // 旧版面板没有这个 endpoint；本地会话已经清掉，这类响应应视为成功退出。
            if (response.ok || [404, 405, 501].includes(response.status)) {
                return { ok: true, status: response.ok ? 'cleared' : 'legacy' };
            }

            const status = response.status ? `HTTP ${response.status}` : '未知响应';
            return { ok: false, status: 'error', error: `退出登录失败（${status}）` };
        } catch {
            // fetch 只有在请求无法完成时才会 reject。服务不可达时，本地退出仍然有效。
            return { ok: true, status: 'unavailable' };
        }
    }

    return { token, isAuthenticated, loginError, usingDefaultPassword, setToken, login, logout, sessionExpired };
});
