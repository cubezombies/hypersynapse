# Proof of learning, and "why did you say that?"

Status: draft 2026-12-23, waiting for the owner's approval.

## 1. Intent

Many products say that they learn. In HyperSynapse the user can check it. Each lesson shows what happened before it and since,
and each answer shows the memories behind it. When there is not enough evidence, it says so.

## 2. What happens today

- Recall leaves an event with the ids of what it returned, but the app gets no name for it. Nobody can later ask what an answer
  was based on, or whether a lesson was there when a task went well.
- A lesson becomes "proven" after three helpful votes from the app. The app marks its own work.
- A real vault with 380 memories had no lesson, no recorded task and no vote. The window must be useful there too.
- **Wording cannot tell which tasks are alike.** Measured on 72 made-up tasks of 12 kinds, with today's comparison: at a setting
  that made no mistakes it found 1 % of the pairs that belong together. At the loosest one tried it found 37 %, and 83 % of
  what it called alike was not.

## 3. Goals

- For each lesson: how often tasks of its kind ran into trouble before it, and since.
- A lesson that changes nothing after enough tasks loses its proven place, and the user hears about it.
- From any answer to the memories behind it, in the brain and as a list.
- A wrong memory can be called wrong there, and what was learned from it is held back until the user has looked at it.

**Non-goals:** a score for the whole vault; proof of cause; explaining what the model did with a memory; judging answers.

**Would make this a failure:** a number that flatters; a claim without enough tasks behind it; wording that says a memory
*caused* an answer; the user's questions stored without being needed; a lesson the user wrote being taken away.

## 4. Approaches

**What counts as proof**
1. *Before and after.* Easy to understand and free, but a count: the trouble might have stopped anyway. **Picked by the owner.**
2. *Leave a lesson out now and then and compare.* The strongest, but some answers get worse, and it takes months. A switch
   that is off, later, if ever.
3. *The app's votes.* Shown as a smaller line below the first.

**Who decides that two tasks are of one kind**
1. *Wording or vectors.* Free. Wording fails the measurement above, and many apps store no vectors. They only choose what to ask first.
2. *The app's model, when it reports a task.* Precise, but every app must change its prompt, and past tasks are never judged.
3. *The app's model, in idle time.* **Used here.** Reflection already asks it questions. No change for apps that have
   reflection, and old and new tasks are judged in the same way.

## 5. Which tasks belong to a lesson

Reflection gets one more kind of question: *is this lesson about this kind of task?* A new lesson is held against past tasks, 20 at a
time, at most the 200 newest. A new task is held against the active lessons, 20 at a time.

- **The judging is blind.** The model sees the lesson and the start of each situation, in mixed order. It does not see when a
  task was, how it ended, or that this is about proof.
- **The result comes from the record,** not from the model: a task had trouble if its outcome was `failure` or `partial`, or if
  something was tried that failed. Both are shown apart in the list of tasks.
- The user can take a task out ("not the same kind"). That stays, whatever is judged later.
- Its own limit, 20 questions a day by default, so that finding new lessons and proving old ones do not compete.
- An app without reflection has no counts, and the window says why.

## 6. What the numbers mean

- *Before* leaves out the task that taught the lesson. A lesson is born from trouble, so counting that task would always flatter.
- *Since* counts tasks after the lesson was written. If the app says which recall a task used (section 8), only tasks where the
  lesson was given count, and the others are shown beside them: "Not given in 2 more tasks: trouble in 1."

| Says | When |
|---|---|
| Too early to say | fewer than 3 tasks before or 5 since |
| Less trouble since | the difference would come up by chance at most 1 time in 10 (Fisher's exact test, one-sided) |
| No clear change | anything else |
| Doesn't seem to help | at least 10 since, with no less trouble than before |

"Doesn't seem to help" takes away the proven place of a lesson the model learned. A lesson the user wrote or confirmed keeps it, and
Catch up asks. Three helpful votes still make a lesson proven, as today: proof can take a place away, never give one, because a
lesson must be used before there is anything to count.

## 7. What the user sees

A lesson, in its details:

    Rebuild native modules after an Electron upgrade          Less trouble since
    Before   ■ ■ ■ □                      trouble in 3 of 4 tasks
    Since    □ □ ■ □ □ □ □ □ □ □ □        trouble in 1 of 11
    The app found it helpful 5 of 6 times.
    This is a count. Something else may have changed too.              [Show the tasks]

Each square is a task, and a click opens it.

**Learning**, a new view: the lessons, the clearest first, with one line above them: "6 lessons: 2 with less trouble since, 1 with no
clear change, 3 too early to say." In a vault without lessons it says what is missing: finished tasks, reflection, or only time.

**Why this answer:** the app opens the window at an answer. The brain lights up its memories and dims the rest. The list beside it says
for each: rule, lesson or memory; how it was found ("same meaning", "same words", "comes with …"); and whether it has been changed or
deleted since. The heading is "What the app had in mind", and below it: "These memories were given to the model. It may not have
used them all."

**This is wrong,** on each memory there: the user corrects it or archives it. Everything learned from it, through any number of
steps, goes to Catch up under "Built on something wrong". Until the user keeps or archives each one, recall leaves it out, except what the
user wrote or confirmed: that stays in use and is only listed. An ordinary edit never does this. One click undoes it.

## 8. For apps

- `recall` also returns `recallId` (null in a read-only vault). The app keeps it with the answer.
- `modelApi.setGiven({ recallId, memoryIds })`, only for an app that puts something else into the prompt than recall returned.
- `recordExperience` takes `recallIds`, up to 100: what the task had been given.
- `userApi.explainRecall({ recallId })`, and the window opened at `index.html#answer=<recallId>`.
- `userApi.lessonProof({ id })`, `learningOverview()`, `setTaskMatch({ lessonId, taskId, belongs })`, `markWrong({ id })`, `undoWrong({ id })`.
- Protocol 1.7.0, additive. Vault format 6. Both clients get all of it.

## 9. Storage and limits

- An answer record holds ids, how each was found and the time, for 90 days (a setting). **No question and no answer text.** Which
  lessons a task had been given is kept with the task for good.
- Matches are kept per lesson and task, with who decided: model or user. Counts are made from them when asked for.
- Deleting a memory removes it from matches. In an answer it is then "a deleted memory", without its title.
- Recall stays within 100 ms at 50,000 memories, and the Learning view opens within 200 ms with 500 lessons and 10,000 tasks.
- A repair keeps the user's own decisions. What the model judged can be judged again.
- An export has all of it except answer records.

## 10. Order of work

1. **The judge, first and alone.** The 72 tasks with a lesson for each kind go to a real local model. It must be right in at least 90 % of
   what it calls the same kind, and find at least 70 %. If it cannot, stop and talk: everything in sections 5 to 7 about before
   and after depends on it. The rest does not.
2. Answer records, `explainRecall` and the brain view. Useful from the first day, without any lesson.
3. "This is wrong".
4. Counts, the lesson card and the Learning view.
5. Losing the proven place, and Catch up.

One release at the end: 0.10.0.

## 11. My calls, open to correction

20 questions a day; 3 before and 5 since before anything is said; 1 in 10 as the limit for chance; 90 days for answers; what was
learned from a wrong memory is left out of recall until looked at; no text of questions is kept, so the window cannot show which question
an answer belonged to (the app can).

## 12. Left to the builder

Table names, the wording of the question to the model, how lit memories are drawn within the present style, the layout on narrow windows.
