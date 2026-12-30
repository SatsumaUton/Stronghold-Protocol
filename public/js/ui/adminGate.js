// public/js/ui/adminGate.js — 「现在能不能打开游戏内管理员工具」的唯一判据。
//
// 维护者的规则（2026-12-12 更新）：
//   **只要在房间里（座位、观战席、隐身观战都算），管理员就能打开管理员工具。**
//   观战管理员只能改房间内其他玩家，不能改自己 —— 服务端会再拦一次。
//
// 历史：2026-10-31 曾规定观战和隐身观战都不能打开。2026-12-12 维护者实测
// 「观战状态下召唤不能用 / 隐身观战打不开工具」，明确要求观战管理员也能用：
// 面板改的是这局的数据，身份与验证码仍由服务端校验，观战位不是安全边界。
//
// 这段逻辑原来散在 mm/client.js（注入脚本，拿不到 React 状态）和 ui/hud.js（监听事件）两处，
// 两边各写一遍容易走样，所以抽到这里，两处都调它。
//
// 注意：**这不是安全边界**。真正的防线在服务端（Match.applyTestCommand 会再查一次 ps.admin），
// 这里只负责「别让不该出现的面板出现」—— 用户体验层面的门。

/**
 * 现在能不能打开管理员工具。
 *
 * @param {any} s store 状态（`store.get()` 的返回值）
 * @returns {boolean}
 */
export function canOpenAdminTools(s) {
  // ① 身份门：必须是管理员账号（owner/admin）。普通玩家 adminId 也是 false。
  if (!s || s.adminId !== true) return false;

  // ①b 权限门（2026-10-31 维护者要求）：
  //   管理员**如果没被授予 tools.game 权限**，连「输入授权码的界面」和「工具界面」
  //   都不能打开 —— 打开界面本身就是越权展示。
  //   这个值由服务端判定（owner 恒真，普通 admin 查权限表）后随 welcome 下发，
  //   前端只照做，不猜。
  if (s.gameTool !== true) return false;

  // ② 必须在「有对局」的状态：大厅、房间等待室里没有对局可改。
  if (!s.match || !s.match.public) return false;

  // ③ 必须能确认「我是谁、我在哪个房间」。
  const room = s.room;
  const myId = s.me && s.me.playerId;
  if (!room || myId == null) return false;

  // ④ 允许对局中的管理员打开（含观战位与隐身观战），但必须确实在这个房间里。
  //    观战管理员只能修改其他玩家，不能修改自己（服务端也会拦）。
  //    隐身观战者既不在 seats 也不在 spectators：服务端只给本人下发 room.hiddenWatch。
  // ⑤ 赛事房（维护者 2026-12-21）：只有最高管理员（owner）能打开；普通 admin 在这一局不显示。
  //    服务端同样会拒（lobby.js 的 ps.admin / g.test 判定），这里只是别把面板露出来。
  if (room.variant === 'tournament') {
    // 后台可关闭赛事房的对局内管理工具（room.state.ownerTools === false）；老节点没有这个键时按允许处理。
    if (room.ownerTools === false) return false;
    const role = (typeof window !== 'undefined' && window.__SP_ACCOUNT_ROLE) || s.accountRole;
    if (role !== 'owner') return false;
  }

  const inSeat = (room.seats || []).some((x) => x && x.playerId === myId);
  const inSpec = (room.spectators || []).some((x) => x && x.playerId === myId);
  return room.hiddenWatch === true || inSeat || inSpec;
}
